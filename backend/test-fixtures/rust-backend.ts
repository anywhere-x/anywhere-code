import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { generateKeyPair } from "@anywhere-x/sdk";
import { secureWindowsStorage } from "@anywhere-code/local-engine-identity";
import { startEngine } from "@anywhere-x/sdk-runtime";
import { stopNodeBackend } from "./process-control";
import { freeFixturePort } from "../src/test-utils/free-fixture-port";

export { freeFixturePort };

const fixtureHost = "127.0.0.1";

function engineBinary() {
  const file = process.env.ANYWHERE_ENGINE_BIN;
  if (!file || !path.isAbsolute(file)) throw new Error("Set ANYWHERE_ENGINE_BIN to the absolute path of the matching Rust anywhere-engine");
  fs.accessSync(file, fs.constants.X_OK);
  return file;
}

function isolatedEnv(directory: string, home: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(key)) env[key] = value;
  }
  return { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    TMPDIR: directory, TMP: directory, TEMP: directory, NO_PROXY: fixtureHost, no_proxy: fixtureHost };
}

/** Real Rust broker with RSA product registration and v11 Device routing. */
export async function startRustFixtureEngine(directory: string, { restart = false, transportKey, allowArchiveDelete = false }: {
  restart?: boolean; transportKey?: string; allowArchiveDelete?: boolean;
} = {}) {
  const home = path.join(directory, "engine-home");
  const dataDir = path.join(directory, "engine");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const config = restart ? JSON.parse(fs.readFileSync(path.join(dataDir, "engine-config.json"), "utf8")) as Record<string, unknown> : {
    server: { deployment_mode: "single", local_devices: "deny", transport_key: transportKey ?? generateKeyPair().privatePem,
      allow_archive_delete: allowArchiveDelete,
      master_keys: { active: "fixture", keys: [{ kid: "fixture", key: randomBytes(32).toString("base64") }] } },
    auth: { allow_product_registration: true },
    components: { store: { type: "sqlite", config: { path: "engine.db" } }, message_bus: { type: "in_process" } },
  };
  const engine = await startEngine({
    executablePath: engineBinary(), dataDir, host: fixtureHost, port: 0,
    env: isolatedEnv(directory, home), config,
  });
  try {
    const url = new URL(engine.baseUrl);
    if (url.protocol !== "http:" || url.hostname !== fixtureHost || !url.port) throw new Error("Rust fixture must bind IPv4 loopback");
    const deadline = AbortSignal.timeout(5_000);
    for (;;) {
      const response = await fetch(`${engine.baseUrl}/readyz`, { redirect: "error", signal: deadline });
      if (response.ok && (await response.json() as { ok: boolean }).ok === true) return engine;
      await delay(30, undefined, { signal: deadline });
    }
  } catch (error) {
    await engine.stop();
    throw error;
  }
}

interface LoopbackModel { baseUrl: string; close(): Promise<void> }

/** Disposable engine, model endpoint and workspace for real route-to-Engine tests. */
export async function startRustConversationFixture(label: string, {
  allowArchiveDelete = false, startModel,
}: { allowArchiveDelete?: boolean; startModel?: () => Promise<LoopbackModel> } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `anywhere-${label}-`)));
  const deviceRoot = path.join(root, "workspace");
  let engine: Awaited<ReturnType<typeof startRustFixtureEngine>> | undefined;
  let model: LoopbackModel | undefined;
  const close = async () => {
    try {
      if (engine) {
        const result = await engine.stop();
        if (result.how !== "terminated" || result.code !== 0) throw new Error("Fixture Engine did not stop cleanly");
      }
    } finally {
      try { await model?.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  };
  try {
    fs.mkdirSync(deviceRoot, { mode: 0o700 });
    engine = await startRustFixtureEngine(root, { allowArchiveDelete });
    if (startModel) model = await startModel();
    else {
      const { startMockModel } = await import("../../../anywhere-harness/packages/mock-model/src/server.mjs");
      model = await startMockModel();
    }
    return { root, deviceRoot, engineBase: engine.baseUrl, modelBase: model!.baseUrl, close };
  } catch (error) {
    await close();
    throw error;
  }
}

interface RustHttpFixtureOptions {
  port?: number;
  runProfilePath?: string;
  tlsBundlePath?: string;
}

/** A real Rust Device with a loopback listener and a separate fixture home. */
export async function startRustHttpDevice(directory: string, credentialPath: string, deviceId: string, {
  port = 0, runProfilePath, tlsBundlePath,
}: RustHttpFixtureOptions = {}) {
  const binary = process.env.ANYWHERE_DEVICE_BIN || path.join(path.dirname(engineBinary()),
    process.platform === "win32" ? "anywhere-device.exe" : "anywhere-device");
  if (!path.isAbsolute(binary)) throw new Error("Set ANYWHERE_DEVICE_BIN to the absolute path of the matching Rust anywhere-device");
  fs.accessSync(binary, fs.constants.X_OK);
  if (process.platform === "win32") {
    const fixtureDirectory = fs.realpathSync(directory);
    const privateFiles = [credentialPath, runProfilePath, tlsBundlePath]
      .filter((file): file is string => file !== undefined);
    for (const file of privateFiles) {
      const relative = path.relative(fixtureDirectory, fs.realpathSync(file));
      if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
        throw new Error("Device fixture material must be inside its temporary directory");
      }
    }
    secureWindowsStorage(fixtureDirectory, ...privateFiles);
  }
  const home = fs.mkdtempSync(path.join(directory, "device-home-"));
  const args = ["http", "--listen", `${fixtureHost}:${port}`, "--device-id", deviceId, "--credential-sha256-file", credentialPath];
  if (runProfilePath !== undefined) args.push("--run-profile-file", runProfilePath);
  if (tlsBundlePath) args.push("--tls-bundle-file", tlsBundlePath);
  const child = spawn(binary, args, {
    cwd: directory, env: isolatedEnv(directory, home), stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const diagnostics: string[] = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => diagnostics.push(chunk));
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const lines = createInterface({ input: child.stdout });
  const readiness = new AbortController();
  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.any([readiness.signal, AbortSignal.timeout(5_000)]) }),
      once(child, "error", { signal: readiness.signal }).then(([error]) => { throw error; }),
      closed.then(({ code, signal }) => { throw new Error(`Fixture Device exited before listening (${code ?? signal}): ${diagnostics.join("").trim()}`); }),
    ]);
    const ready = JSON.parse(String(line)) as { type?: string; address?: string };
    if (ready.type !== "listening" || !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(ready.address ?? "")) {
      throw new Error("Fixture Device did not report a loopback listener");
    }
    return {
      address: new URL(`${tlsBundlePath ? "https" : "http"}://${ready.address}`),
      async stop() {
        const stopRequested = child.exitCode === null && child.signalCode === null && child.kill("SIGTERM");
        const deadline = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, 10_000);
        try {
          const { code, signal } = await closed;
          const windowsTermination = process.platform === "win32" && stopRequested && code === null && signal === "SIGTERM";
          if (!windowsTermination && (code !== 0 || signal !== null)) { throw new Error(`Fixture Device did not exit cleanly (${code ?? signal})`); }
        } finally { clearTimeout(deadline); }
      },
    };
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    throw error;
  } finally {
    readiness.abort();
    lines.close();
    child.stdout.resume();
  }
}

/** Start the real HTTPS listener using the fixture's existing certificate and token. */
export async function startRustHttpsDevice(directory: string, deviceId: string, token: string,
  tls: { cert: string; key: string }, port: number, workspace: string) {
  const materials = fs.mkdtempSync(path.join(directory, "device-tls-"));
  const privateFile = (name: string, content: string) => {
    const file = path.join(materials, name);
    fs.writeFileSync(file, content, { mode: 0o600, flag: "wx" });
    return file;
  };
  const credentialPath = privateFile("credential.sha256", createHash("sha256").update(token).digest("hex") + "\n");
  // The Run profile is read as strict JSON: an unknown field refuses the whole file at startup, so it lists
  // exactly what the Device's `RunProfile` accepts. The fixture runs a PTY and an unsandboxed command, so it
  // declares both; `stdio_cwd` must exist as a directory.
  const runProfilePath = privateFile("run-profile.json", JSON.stringify({
    allow_unsandboxed: true, allow_pty: true, stdio_cwd: workspace }));
  const tlsBundlePath = privateFile("listener.pem", `${tls.cert.trimEnd()}\n${tls.key.trimEnd()}\n`);
  return startRustHttpDevice(directory, credentialPath, deviceId, { port, runProfilePath, tlsBundlePath });
}

/** A generated CA and IP SAN, only for the fixture's loopback reverse proxy. */
export function loopbackTlsFixture(directory: string) {
  fs.writeFileSync(path.join(directory, "fixture.cnf"), `[req]
distinguished_name=dn
[dn]
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
subjectAltName=IP:${fixtureHost}
`, { mode: 0o600 });
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: directory, timeout: 5_000, stdio: "pipe" });
  const keyArgs = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes"];
  openssl("req", "-new", "-x509", ...keyArgs, "-sha256", "-days", "1", "-config", "fixture.cnf", "-extensions", "ca",
    "-subj", "/CN=Reverse proxy fixture CA", "-keyout", "ca.key", "-out", "ca.pem");
  openssl("req", "-new", ...keyArgs, "-config", "fixture.cnf", "-subj", "/CN=Reverse proxy fixture",
    "-keyout", "leaf.key", "-out", "leaf.csr");
  openssl("x509", "-req", "-sha256", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-days", "1", "-extfile", "fixture.cnf", "-extensions", "leaf", "-out", "leaf.pem");
  const read = (name: string) => fs.readFileSync(path.join(directory, name), "utf8");
  return { ca: read("ca.pem"), cert: read("leaf.pem"), key: read("leaf.key") };
}

/** Start the real product, with an owned port and exactly this launch's readiness event. */
export function createRustBackendFixture(owner: string) {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-rust-backend-")));
  const home = path.join(temporary, "home"), root = path.join(temporary, "profile");
  const config = path.join(temporary, "product.yaml");
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(config, "engine:\n  runtime: true\n", { mode: 0o600 });
  let child: ChildProcess | undefined;
  let output = "";
  const collect = (chunk: Buffer) => { output = (output + String(chunk)).slice(-16000); };
  const isRunning = () => Boolean(child?.pid && child.exitCode === null && child.signalCode === null);
  async function stop() {
    if (!isRunning() || !child) return child?.exitCode ?? null;
    const running = child;
    const cancel = setTimeout(() => {
      if (running.exitCode !== null || running.signalCode !== null || !running.pid) return;
      if (process.platform === "win32") running.kill("SIGKILL");
      else process.kill(-running.pid, "SIGKILL");
    }, 12_000);
    try { return await stopNodeBackend(running); }
    finally { clearTimeout(cancel); }
  }
  async function launch(expectReady: boolean): Promise<number | undefined> {
    if (isRunning()) throw new Error("Stop the previous fixture backend before launching another");
    const binary = engineBinary();
    const port = await freeFixturePort();
    const launchId = randomUUID();
    output = "";
    const running = spawn(process.execPath, ["--import", pathToFileURL(require.resolve("tsx")).href, path.resolve(__dirname, "../src/index.ts")], {
      cwd: temporary,
      env: { ...isolatedEnv(temporary, home), NODE_ENV: "test", HOST: fixtureHost, PORT: String(port),
        ANYWHERE_ENGINE_BIN: binary, ANYWHERE_PRODUCT_DATA_ROOT: root, ANYWHERE_GLOBAL_HOME: home,
        ANYWHERE_PRODUCT_CONFIG: config, ANYWHERE_DEFAULT_USER_ID: owner, ANYWHERE_DEV_LAUNCH_ID: launchId },
      detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
    });
    child = running;
    running.stdout!.on("data", collect);
    running.stderr!.on("data", collect);
    const lines = createInterface({ input: running.stdout! });
    try {
      return await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Backend fixture timed out: ${output}`)), 20_000);
        const finish = (callback: () => void) => { clearTimeout(timeout); callback(); };
        lines.on("line", line => {
          if (!line.startsWith("[startup] {")) return;
          const fact = JSON.parse(line.slice("[startup] ".length)) as { phase: string; status: string; launch_id: string; pid: number; host: string; port: number };
          if (fact.phase !== "backend_ready" || fact.status !== "completed") return;
          if (fact.launch_id !== launchId || fact.pid !== running.pid || fact.host !== fixtureHost || fact.port !== port) {
            finish(() => reject(new Error("Readiness did not belong to the current fixture process")));
          } else if (expectReady) finish(() => resolve(undefined));
          else finish(() => reject(new Error("Rejected fixture profile unexpectedly became ready")));
        });
        running.once("error", error => finish(() => reject(error)));
        running.once("close", (code, signal) => finish(() => {
          if (expectReady) reject(new Error(`Backend fixture exited ${code ?? signal}: ${output}`));
          else resolve(code ?? -1);
        }));
      });
    } finally { lines.close(); }
  }
  return { root, home, launch, stop, output: () => output,
    async cleanup() { try { await stop(); } finally { fs.rmSync(temporary, { recursive: true, force: true }); } } };
}
