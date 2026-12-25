import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, request as forwardRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createTlsServer, type Server as TlsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import Database from "better-sqlite3";
import { startRustHttpDevice } from "../../test-fixtures/rust-backend";
import express from "express";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { prepareHttpDeviceToken } from "../services/http-device-config";
import router from "./terminals";

const state = vi.hoisted(() => ({ db: undefined as Database.Database | undefined }));
vi.mock("../db", () => ({ getDb: () => state.db }));

const host = "127.0.0.1";
const owner = "terminal-https-fixture-user";
const deviceRef = "catalogue-https-fixture";
const stableDeviceId = "runtime-https-fixture";
const sessionId = "terminal-https-fixture-session";
const rttMs = 50;
const sampleCount = 20;

// The actual JS child refuses pipes and disables line discipline echo. Only it
// can produce the framed byte. The readiness file lets the PTY stay silent.
const echoProgram = `
if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(1);
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', bytes => {
  for (const byte of bytes) process.stdout.write(Buffer.from([91, byte, 93]));
});
require('node:fs').writeFileSync(process.argv[2], 'ready');
`;

function makeTlsFiles(directory: string) {
  const extensionFile = "leaf.cnf";
  fs.writeFileSync(path.join(directory, extensionFile), `basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=IP:${host}
`);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: directory, timeout: 5_000, stdio: "pipe" });
  const keyArgs = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes"];
  openssl("req", "-new", "-x509", ...keyArgs, "-sha256", "-days", "1", "-subj", "/CN=Terminal integration CA",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout", "ca.key", "-out", "ca.pem");
  openssl("req", "-new", ...keyArgs, "-subj", "/CN=Terminal fixture", "-keyout", "leaf.key", "-out", "leaf.csr");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-days", "1", "-sha256", "-extfile", extensionFile, "-out", "leaf.pem");
  const read = (file: string) => fs.readFileSync(path.join(directory, file), "utf8");
  return { ca: read("ca.pem"), key: read("leaf.key"), cert: read("leaf.pem") };
}

async function listen(server: Server | TlsServer) {
  server.listen(0, host);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function close(server?: Server | TlsServer) {
  if (!server?.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function withoutConnectionHeaders(headers: IncomingHttpHeaders) {
  const { connection: _connection, "keep-alive": _keepAlive, ...remaining } = headers;
  return remaining;
}

type DevicePost = {
  operation: string;
  device_id: string;
  runtime_instance_id?: string;
  params: { terminal_id?: string; follow?: boolean };
  authorization: { auth_context: { kind: string; authorization_context_id: string } };
};
type Hit = { name: string; socketId: number | undefined; binding?: DevicePost["authorization"]["auth_context"];
  deviceId?: string; runtimeInstanceId?: string; terminalId?: string; follow?: boolean };

function observeTls(tls: { key: string; cert: string }, runtimePort: () => number) {
  let handshakes = 0;
  const sockets = new WeakMap<Socket, number>();
  const hits: Hit[] = [];
  const followReady = Promise.withResolvers<string | undefined>();
  let pause: { arrive: (hit: Hit) => void; release: Promise<void> } | undefined;
  // The proxy adds one fixed RTT before dispatching every request. The stream
  // itself is piped as it arrives so each keystroke takes just its actual RPCs.
  const server = createTlsServer(tls, async (req, res) => {
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const route = `${req.method} ${req.url}`;
      const post = route === "POST /v1/device" ? JSON.parse(body.toString("utf8")) as DevicePost : undefined;
      const hit = { name: post?.operation ?? route, socketId: sockets.get(req.socket),
        binding: post?.authorization.auth_context, deviceId: post?.device_id, runtimeInstanceId: post?.runtime_instance_id,
        terminalId: post?.params.terminal_id, follow: post?.params.follow };
      hits.push(hit);
      if (hit.name === "terminal.input" && pause) {
        const gate = pause;
        pause = undefined;
        gate.arrive(hit);
        await gate.release;
      }
      await delay(rttMs, undefined, { signal: abort.signal });
      const upstream = forwardRequest({ host, port: runtimePort(), method: req.method, path: req.url,
        headers: withoutConnectionHeaders(req.headers), signal: abort.signal }, reply => {
        const contentType = reply.headers["content-type"];
        reply.on("error", error => res.destroy(error));
        res.writeHead(reply.statusCode!, withoutConnectionHeaders(reply.headers));
        if (contentType?.startsWith("text/event-stream")) res.flushHeaders();
        if (post?.operation === "terminal.output" && post.params.follow) followReady.resolve(contentType);
        reply.pipe(res);
      });
      upstream.on("error", error => res.destroy(error));
      upstream.end(body.length ? body : undefined);
    } catch (error) {
      if (!abort.signal.aborted) res.destroy(error as Error);
    }
  });
  server.on("secureConnection", socket => sockets.set(socket, ++handshakes));
  return { server, hits, followReady: followReady.promise, handshakes: () => handshakes,
    pauseNextInput() {
      const arrived = Promise.withResolvers<Hit>();
      const released = Promise.withResolvers<void>();
      pause = { arrive: arrived.resolve, release: released.promise };
      return { arrived: arrived.promise, release: released.resolve };
    },
  };
}

let directory: string;
let root: string;
let runtime: Awaited<ReturnType<typeof startRustHttpDevice>> | undefined;
let runtimePort: number;
let observation: ReturnType<typeof observeTls>;
let productServer: Server;
let productOrigin: string;
let followAbort: AbortController;
const credential = `dc1_${randomBytes(32).toString("base64url")}`;

async function startRuntime() {
  const digestPath = path.join(directory, "credential.sha256");
  const profilePath = path.join(directory, "run-profile.json");
  fs.writeFileSync(digestPath, createHash("sha256").update(credential).digest("hex") + "\n", { mode: 0o600 });
  // Strict JSON: an unknown field refuses the whole profile at startup.
  fs.writeFileSync(profilePath, JSON.stringify({ allow_unsandboxed: true, allow_pty: true, stdio_cwd: root }),
    { mode: 0o600 });
  runtime = await startRustHttpDevice(directory, digestPath, stableDeviceId, { runProfilePath: profilePath });
  runtimePort = Number(runtime.address.port);
}

beforeEach(async () => {
  followAbort = new AbortController();
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-terminal-https-")));
  root = path.join(directory, "workspace");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "echo.cjs"), echoProgram);
  const tls = makeTlsFiles(directory);
  await startRuntime();
  observation = observeTls(tls, () => runtimePort);
  const endpoint = `https://${host}:${await listen(observation.server)}`;

  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  const rowId = "https-fixture-row";
  const sealed = prepareHttpDeviceToken({ ownerUserId: owner, rowId, endpoint, tlsCaPem: tls.ca, token: credential });
  state.db.prepare(`INSERT INTO devices (id, owner_user_id, device_id, name, type, base_url, headers, config, created_at, updated_at)
    VALUES (?, ?, ?, 'Terminal HTTPS fixture', 'http', ?, ?, ?, 'fixture', 'fixture')`)
    .run(rowId, owner, deviceRef, endpoint, sealed, JSON.stringify({ root_path: root, tls_ca_pem: tls.ca }));
  state.db.prepare(`INSERT INTO sessions (id, owner_user_id, agent_id, workspaces, created_at, updated_at)
    VALUES (?, ?, 'unused-fixture-agent', '[]', 'fixture', 'fixture')`).run(sessionId, owner);
  productServer = createServer(express().use(express.json()).use("/api/terminals", router));
  productOrigin = `http://${host}:${await listen(productServer)}`;
});

afterEach(async () => {
  followAbort.abort();
  try { await Promise.all([close(productServer), close(observation?.server), runtime?.stop()]); }
  finally {
    runtime = undefined;
    state.db?.close();
    state.db = undefined;
    if (directory) await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

function post(route: string, body: unknown, signal = AbortSignal.timeout(5_000)) {
  return fetch(`${productOrigin}/api/terminals/${route}`, { method: "POST", signal,
    headers: { "content-type": "application/json", "X-User-Id": owner }, body: JSON.stringify(body) });
}

function terminalStream(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let offset = 0;
  async function next() {
    for (;;) {
      const split = pending.indexOf("\n\n");
      if (split === -1) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE closed before the expected PTY echo");
        pending += decoder.decode(chunk.value, { stream: true });
      } else {
        const data = pending.slice(0, split).split("\n").find(line => line.startsWith("data: "));
        pending = pending.slice(split + 2);
        if (data) return JSON.parse(data.slice(6)) as { event: string; data_base64: string; next_offset: number };
      }
    }
  }
  const windows = process.platform === "win32";
  async function readOutput() {
    const frame = await next();
    expect(frame.event, JSON.stringify(frame)).toBe("output");
    const bytes = Buffer.from(frame.data_base64, "base64");
    offset += bytes.length;
    expect(frame.next_offset).toBe(offset);
    return bytes;
  }
  const visible = (bytes: Buffer) => windows ? Buffer.from(stripVTControlCharacters(bytes.toString("utf8"))) : bytes;
  return {
    async readKey(key: number) {
      const expected = Buffer.from([91, key, 93]);
      let received: Buffer = Buffer.alloc(0);
      while (visible(received).length < expected.length) {
        received = Buffer.concat([received, await readOutput()]);
      }
      const arrived = performance.now();
      expect(visible(received), `terminal raw bytes ${received.toString("hex").slice(0, 512)}`).toEqual(expected);
      return arrived;
    },
    close() {
      followAbort.abort();
      reader.releaseLock();
    },
  };
}

async function openTerminal(readyFile: string) {
  // Use the native console input APIs on Windows and the real POSIX PTY on
  // other hosts. Both decouple the framed response from terminal echo.
  const command = process.platform === "win32"
    ? `[IO.File]::WriteAllText([IO.Path]::Combine([Environment]::CurrentDirectory, '${readyFile}'), 'ready'); while ($true) { $key = [Console]::ReadKey($true); [Console]::Write('[' + $key.KeyChar + ']') }`
    : `exec '${process.execPath.replaceAll("'", "'\\''")}' ./echo.cjs ./${readyFile}`;
  const opened = await post("open", { session_id: sessionId, device_id: deviceRef, command,
    cols: 80, rows: 24, apply_sandbox: false });
  const openResult = await opened.json() as { terminal_id: string };
  expect(opened.status, JSON.stringify(openResult)).toBe(200);
  const { terminal_id: terminalId } = openResult;
  const row = state.db!.prepare("SELECT stable_device_id, runtime_instance_id, runtime_terminal_id FROM terminals WHERE id = ?")
    .get(terminalId) as { stable_device_id: string; runtime_instance_id: string; runtime_terminal_id: string };
  expect(row.stable_device_id).toBe(stableDeviceId);
  await vi.waitFor(() => expect(fs.existsSync(path.join(root, readyFile))).toBe(true), { timeout: 3_000 });
  return { terminalId, runtimeInstanceId: row.runtime_instance_id, runtimeTerminalId: row.runtime_terminal_id };
}

async function followTerminal(terminalId: string) {
  // No input is sent until both the Runtime and the product have admitted
  // follow on a PTY that has emitted nothing. The timer is a hang guard.
  const signal = AbortSignal.any([followAbort.signal, AbortSignal.timeout(10_000)]);
  const followed = await post("output", { terminal_id: terminalId, follow: true }, signal);
  expect(followed.status).toBe(200);
  expect(followed.headers.get("content-type")).toContain("text/event-stream");
  signal.throwIfAborted();
  const upstreamType = await Promise.race([observation.followReady, once(signal, "abort").then(() => { throw signal.reason; })]);
  expect(upstreamType).toContain("text/event-stream");
  return terminalStream(followed);
}

function input(terminalId: string, inputId: string, key: number, signal?: AbortSignal) {
  return post("input", { terminal_id: terminalId, input_id: inputId, data_base64: Buffer.from([key]).toString("base64") }, signal);
}

function nearestRank(samples: number[], percentile: number) {
  const sorted = [...samples].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(percentile * sorted.length) - 1].toFixed(1));
}

it("opens an idle HTTPS follow and delivers real PTY echo through the product SSE with a bounded upstream budget", async () => {
  const { terminalId, runtimeInstanceId, runtimeTerminalId } = await openTerminal("ready");
  const openHits = observation.hits.slice();
  const openHandshakes = observation.handshakes();
  const stream = await followTerminal(terminalId);
  const followHits = observation.hits.slice(openHits.length);
  const followHandshakes = observation.handshakes() - openHandshakes;
  const inputHits: Hit[][] = [];
  const inputHandshakes: number[] = [];
  const samples: number[] = [];
  try {
    for (let i = 0; i < sampleCount; i++) {
      const key = 97 + i;
      const startHit = observation.hits.length;
      const startHandshake = observation.handshakes();
      const inputId = `fixture-key-${i}`;
      const started = performance.now();
      const [reply, arrival] = await Promise.all([input(terminalId, inputId, key), stream.readKey(key)]);
      expect(reply.status, `terminal input HTTP ${reply.status}`).toBe(200);
      expect(await reply.json()).toMatchObject({ terminal_id: runtimeTerminalId, input_id: inputId, accepted: true, duplicate: false });
      samples.push(arrival - started);
      inputHits.push(observation.hits.slice(startHit));
      inputHandshakes.push(observation.handshakes() - startHandshake);
    }
  } finally {
    stream.close();
  }

  const counts = Object.fromEntries([...new Set(observation.hits.map(hit => hit.name))]
    .map(name => [name, observation.hits.filter(hit => hit.name === name).length]));
  console.info("[terminal HTTPS]", JSON.stringify({ rttMs, samples: samples.length, p50Ms: nearestRank(samples, 0.50), p95Ms: nearestRank(samples, 0.95),
    counts, open: openHits.map(hit => hit.name), follow: followHits.map(hit => hit.name), input: inputHits[0].map(hit => hit.name),
    tls: { total: observation.handshakes(), open: openHandshakes, follow: followHandshakes, input: inputHandshakes } }));
  expect(openHits.map(hit => hit.name)).toEqual(["GET /v1/device/identity", "capabilities", "terminal.open"]);
  expect(followHits.map(hit => hit.name)).toEqual(["terminal.output"]);
  expect(inputHits.map(batch => batch.map(hit => hit.name))).toEqual(Array.from({ length: sampleCount }, () => ["terminal.input"]));
  expect(openHandshakes).toBe(1);
  expect(followHandshakes).toBe(1);
  // The long-lived follow has a dedicated TLS connection. Every input reuses
  // the control connection from open, including the first key.
  expect(inputHandshakes).toEqual(Array<number>(sampleCount).fill(0));
  expect(observation.handshakes()).toBe(2);
  const openSocket = openHits[0].socketId;
  const followSocket = followHits[0].socketId;
  expect(openSocket).toEqual(expect.any(Number));
  expect(followSocket).toEqual(expect.any(Number));
  expect(followSocket).not.toBe(openSocket);
  const directBinding = { kind: "direct_device", authorization_context_id: terminalId };
  expect(openHits[1]).toMatchObject({ deviceId: stableDeviceId, binding: directBinding, socketId: openSocket });
  expect(openHits[2]).toMatchObject({ deviceId: stableDeviceId, binding: directBinding, socketId: openSocket, runtimeInstanceId });
  const boundPty = { deviceId: stableDeviceId, binding: directBinding, runtimeInstanceId, terminalId: runtimeTerminalId };
  expect(followHits[0]).toMatchObject({ ...boundPty, socketId: followSocket, follow: true });
  for (const [hit] of inputHits) expect(hit).toMatchObject({ ...boundPty, socketId: openSocket });
});

it("does not send an in-flight key to the replacement PTY when the Runtime restarts behind the same HTTPS endpoint", async () => {
  const old = await openTerminal("original-ready");
  const gate = observation.pauseNextInput();
  const inFlight = input(old.terminalId, "old-input", 120, AbortSignal.timeout(10_000));
  try {
    const held = await Promise.race([gate.arrived, inFlight.then(reply => {
      throw new Error(`Old input returned HTTP ${reply.status} before it reached the proxy`);
    })]);
    expect(held).toMatchObject({ deviceId: stableDeviceId, runtimeInstanceId: old.runtimeInstanceId, terminalId: old.runtimeTerminalId });

    await runtime!.stop();
    runtime = undefined;
    await startRuntime();
    const fresh = await openTerminal("replacement-ready");
    expect(fresh.runtimeInstanceId).not.toBe(old.runtimeInstanceId);
    expect(fresh.runtimeTerminalId).not.toBe(old.runtimeTerminalId);
    const stream = await followTerminal(fresh.terminalId);
    try {
      gate.release();
      const refused = await inFlight;
      expect(refused.ok).toBe(false);
      expect(await refused.json()).toMatchObject({ code: expect.stringMatching(/^(TERMINAL_NOT_FOUND|RUNTIME_INSTANCE_MISMATCH)$/) });
      const [accepted] = await Promise.all([input(fresh.terminalId, "new-input", 121), stream.readKey(121)]);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({ terminal_id: fresh.runtimeTerminalId, accepted: true });
      expect(observation.hits.filter(hit => hit.name === "terminal.input")).toMatchObject([
        { runtimeInstanceId: old.runtimeInstanceId, terminalId: old.runtimeTerminalId },
        { runtimeInstanceId: fresh.runtimeInstanceId, terminalId: fresh.runtimeTerminalId },
      ]);
    } finally { stream.close(); }
  } finally { gate.release(); }
});
