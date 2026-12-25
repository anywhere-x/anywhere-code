import assert from "node:assert/strict";
import { once } from "node:events";
import { createReadStream, fstatSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { createServer, request } from "node:http";
import { isAbsolute } from "node:path";

export async function clusterFixtureDirectory(directory) {
  assert.ok(directory && isAbsolute(directory), "the cluster fixture root must be absolute");
  const stat = await lstat(directory);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700,
    "the cluster fixture root must be an owner-only directory");
  return realpath(directory);
}

export async function readClusterProduct(descriptor) {
  assert.ok(descriptor === "3", "the cluster product fixture must use inherited descriptor 3");
  const fd = 3;
  const stat = fstatSync(fd);
  assert.ok(stat.isFIFO() || stat.isSocket(), "the cluster product descriptor must be a pipe");
  const input = createReadStream(null, { fd, signal: AbortSignal.timeout(5_000), highWaterMark: 4096 });
  let registration;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of input) {
      size += chunk.length;
      if (size > 65536) throw new Error("credential fixture exceeds the byte limit");
      chunks.push(chunk);
    }
    registration = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { throw new Error("could not read the cluster product registration from its private pipe"); }
  assert.ok(registration && Object.keys(registration).length === 4
    && typeof registration.product_id === "string" && /^[!-~]{1,128}$/.test(registration.product_id)
    && typeof registration.private_key_pem === "string" && registration.private_key_pem.includes("PRIVATE KEY")
    && registration.product_auth_version === "1" && registration.product_key_version === "1",
  "the cluster product fixture is not a v1 product registration");
  return registration;
}

export function loopbackOrigin(value) {
  const url = new URL(value);
  assert.equal(url.protocol, "http:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.ok(Number(url.port) > 0 && url.href === url.origin + "/", "expected a bare loopback Engine origin");
  return url;
}

export async function listenLoopback(server) {
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    async close() {
      const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

export async function startSmokeAuth(accounts) {
  const server = createServer((req, res) => {
    const accountNo = accounts.get(req.headers.cookie);
    if (req.method !== "GET" || req.url !== "/account" || !accountNo) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: true, data: { accountNo } }));
  });
  const listener = await listenLoopback(server);
  return { ...listener, url: listener.origin + "/account" };
}

const productToolsPath = "/api/product-tools/mcp";

/** Record the synthetic turn's MCP traffic and forward it to the real product route. */
export async function startProductToolsWitness() {
  let backend, observation;
  const server = createServer(async (incoming, outgoing) => {
    if (incoming.url !== productToolsPath || !backend) { outgoing.writeHead(404).end(); return; }
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > 256 * 1024) { outgoing.writeHead(413, { connection: "close" }).end(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      let fact;
      if (observation && incoming.method === "POST") {
        const message = JSON.parse(body.toString("utf8"));
        const method = message.method;
        const deviceWireMarker = method === "initialize"
          ? message.params?.clientInfo?.name === "anywhere-device"
          : method === "notifications/initialized" ? message.id === undefined : /^rpc-[a-f0-9]{32}$/.test(message.id);
        fact = { method, deviceWireMarker, version: incoming.headers["mcp-protocol-version"],
          cookieFree: incoming.headers.cookie === undefined };
        observation.events.push(fact);
        if (method === "tools/call") {
          const { session_id, agent_id, run_id, call_id, workspace } = message.params?._meta ?? {};
          fact.name = message.params?.name;
          fact.meta = { session_id, agent_id, run_id, call_id, workspace };
          // Used only for in-memory credential separation assertions.
          observation.authorization = incoming.headers.authorization;
        }
      }
      const forward = request(backend, { path: productToolsPath, method: incoming.method, agent: false,
        headers: { ...incoming.headers, host: backend.host } }, response => {
        if (fact) fact.status = response.statusCode;
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      });
      forward.on("error", () => {
        if (!outgoing.headersSent) outgoing.writeHead(502).end();
        else outgoing.destroy();
      });
      outgoing.on("close", () => { if (!outgoing.writableEnded) forward.destroy(); });
      forward.setTimeout(10_000, () => forward.destroy());
      forward.end(body);
    } catch {
      if (!outgoing.headersSent) outgoing.writeHead(400).end();
      else outgoing.destroy();
    }
  });
  const listener = await listenLoopback(server);
  return { ...listener,
    attach(origin) { backend = loopbackOrigin(origin); },
    watch() { return observation = { events: [], authorization: undefined }; },
  };
}

function observeQuestionRequest(incoming, fact, sessionId) {
  const chunks = [];
  let bytes = 0;
  incoming.on("data", chunk => {
    bytes += chunk.length;
    if (bytes <= 256 * 1024) chunks.push(chunk);
    else chunks.length = 0;
  });
  incoming.once("end", () => {
    if (!chunks.length) return;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.session_id !== sessionId) return;
      fact.sessionId = sessionId;
      fact.agentId = body.agent_id;
      if (fact.path === "/sessions/blocks/respond") fact.blockId = body.block_id;
      if (fact.path === "/sessions/updates/subscribe") {
        fact.hasObservationCursor = typeof body.observation_cursor === "string" && body.observation_cursor.length > 0;
      }
      if (fact.path !== "/sessions/inputs/submit") return;
      const mcp = body.config?.mcps?.find(item => item.name === "anywhere-app");
      const local = body.config?.devices?.list?.find(item => item.id === "local");
      fact.question = { requestId: body.request_id, transport: mcp?.transport, device: mcp?.device,
        localType: local?.type, localEndpoint: local?.endpoint,
        emptyWorkspaces: body.config?.workspaces?.list?.length === 0 && !Object.hasOwn(body.config.workspaces, "active"),
        deviceSealed: typeof local?.token?.$enc === "string", callbackSealed: typeof mcp?.headers?.Authorization?.$enc === "string" };
    } catch { /* The smoke requires the observed identity and config fields. */ }
  });
}

/** Forward ordinary product HTTP to B, answers to C when supplied, and device upgrades to A. */
export async function startSplitEngineProxy(wsOrigin, callOrigin, replyOrigin) {
  const wsNode = loopbackOrigin(wsOrigin);
  const callNode = loopbackOrigin(callOrigin);
  const replyNode = replyOrigin ? loopbackOrigin(replyOrigin) : callNode;
  assert.equal(new Set([wsNode.origin, callNode.origin, replyNode.origin]).size, replyOrigin ? 3 : 2);
  const upgradePath = "/v1/device-endpoints/connect";
  const calls = [], upgrades = [], upstreamSockets = new Set();
  let questionSession;
  const server = createServer((incoming, outgoing) => {
    const path = incoming.url?.split("?")[0];
    const target = path === "/sessions/blocks/respond" ? replyNode : callNode;
    const fact = { method: incoming.method, path, node: target.origin };
    calls.push(fact);
    if (questionSession && ["/sessions/updates/subscribe", "/sessions/inputs/submit", "/sessions/blocks/respond"].includes(path)) {
      observeQuestionRequest(incoming, fact, questionSession);
    }
    const forward = request(target, { path: incoming.url, method: incoming.method,
      headers: { ...incoming.headers, host: target.host }, agent: false }, response => {
      fact.status = response.statusCode;
      fact.peerPort = response.socket.remotePort;
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    forward.on("error", () => {
      if (!outgoing.headersSent) outgoing.writeHead(502).end();
      else outgoing.destroy();
    });
    incoming.on("error", () => forward.destroy());
    outgoing.on("close", () => { if (!outgoing.writableEnded) forward.destroy(); });
    incoming.pipe(forward);
  });
  server.on("upgrade", (incoming, client, initial) => {
    client.on("error", () => client.destroy());
    if (incoming.url !== upgradePath) {
      client.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const fact = { node: wsNode.origin, path: incoming.url, status: undefined, socket: client };
    upgrades.push(fact);
    const forward = request(wsNode, { path: upgradePath, headers: { ...incoming.headers, host: wsNode.host }, agent: false });
    client.once("close", () => forward.destroy());
    forward.on("error", () => client.destroy());
    forward.on("response", response => {
      fact.status = response.statusCode;
      response.resume();
      client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    });
    forward.on("upgrade", (response, socket, head) => {
      fact.status = response.statusCode;
      fact.peerPort = socket.remotePort;
      upstreamSockets.add(socket);
      socket.on("error", () => client.destroy());
      socket.once("close", () => { upstreamSockets.delete(socket); client.destroy(); });
      client.once("close", () => socket.destroy());
      if (client.destroyed) { socket.destroy(); return; }
      const headers = [];
      for (let index = 0; index < response.rawHeaders.length; index += 2) {
        headers.push(response.rawHeaders[index] + ": " + response.rawHeaders[index + 1]);
      }
      client.write("HTTP/1.1 101 Switching Protocols\r\n" + headers.join("\r\n") + "\r\n\r\n");
      if (head.length) client.write(head);
      if (initial.length) socket.write(initial);
      client.pipe(socket).pipe(client);
    });
    forward.end();
  });
  const listener = await listenLoopback(server);
  return { ...listener, calls, upgrades,
    watchQuestionSession(sessionId) { questionSession = sessionId; },
    async close() {
      for (const socket of upstreamSockets) socket.destroy();
      await listener.close();
    },
  };
}
