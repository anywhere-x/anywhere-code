import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateKeyPair, jwtAuth, AnywhereClient, probeProductIdentity, registerProduct, sealValue } from "@anywhere-x/engine-sdk";
import { startEngine, type EngineProcess } from "@anywhere-x/engine-runtime";

export async function registerConfigFixture(engineBase: string, name: string, fetch?: typeof globalThis.fetch) {
  const registration = await registerProduct({ baseUrl: engineBase, name });
  const { identity } = await probeProductIdentity({
    baseUrl: engineBase, productId: registration.product_id, privateKeyPem: registration.private_key_pem,
  });
  const auth = jwtAuth(registration.private_key_pem, registration.product_id, {
    productAuthVersion: identity.product_auth_version, productKeyVersion: identity.product_key_version,
  });
  const connect = (baseUrl: string, observe?: typeof globalThis.fetch) => new AnywhereClient({ baseUrl, auth, fetch: observe });
  return {
    client: connect(engineBase, fetch), connect,
    seal: (plaintext: string) => sealValue(plaintext, registration.transport_public_key_pem),
  };
}

/** Local Shell requires the Engine-owned Device process and a restartable private profile. */
export async function startRustLocalConfigFixture(startModel: () => Promise<{ baseUrl: string; close(): Promise<void> }>) {
  const binary = process.env.ANYWHERE_ENGINE_BIN;
  if (!binary || !path.isAbsolute(binary)) throw new Error("Set ANYWHERE_ENGINE_BIN to the absolute path of the matching Rust anywhere-engine");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "anywhere-permission-")));
  const deviceRoot = join(root, "workspace"), home = join(root, "home");
  let engine: EngineProcess | undefined;
  let model: Awaited<ReturnType<typeof startModel>> | undefined;
  const launch = () => startEngine({ executablePath: binary, dataDir: join(root, "engine"), host: "127.0.0.1", port: 0,
    env: { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, TMPDIR: root, TMP: root, TEMP: root },
    config,
  });
  const stop = async () => {
    if (!engine) return;
    const result = await engine.stop();
    engine = undefined;
    if (result.how !== "terminated" || result.code !== 0) throw new Error("Permission fixture Engine did not stop cleanly");
  };
  const close = async () => {
    try { await stop(); }
    finally {
      try { await model?.close(); }
      finally { rmSync(root, { recursive: true, force: true }); }
    }
  };
  let config: Record<string, unknown>;
  try {
    for (const directory of [deviceRoot, home]) mkdirSync(directory, { mode: 0o700 });
    const filesystemRoot = path.parse(root).root;
    config = {
      server: { deployment_mode: "single", local_devices: "allow", transport_key: generateKeyPair().privatePem,
        master_keys: { active: "fixture", keys: [{ kid: "fixture", key: randomBytes(32).toString("base64") }] },
        local_runtime: { profile_dir: join(root, "local-runtime"), scope: {
          operations: ["capabilities", "exec", "file.stat", "process.status", "process.log", "process.wait", "process.terminate"],
          read_roots: [filesystemRoot], write_roots: [filesystemRoot], deny_roots: [], allow_unsandboxed: false,
        } },
      },
      auth: { allow_product_registration: true },
      components: { store: { type: "sqlite", config: { path: "engine.db" } }, message_bus: { type: "in_process" } },
    };
    engine = await launch();
    model = await startModel();
    return { root, deviceRoot, engineBase: engine.baseUrl, modelBase: model.baseUrl, close,
      async restart() { await stop(); engine = await launch(); return engine.baseUrl; },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

interface ChatTurn {
  model: string;
  stream?: boolean;
  reasoning_effort?: string;
  messages: Array<{ role: string; tool_call_id?: string; content?: string }>;
  tools?: Array<{ function: { name: string } }>;
}
interface ChatReply { text?: string; tool?: { id: string; name: string; arguments: Record<string, string> } }

/** Preserve the product's Chat Completions main/reviewer protocol and thinking tiers. */
export async function startRustPermissionChatFixture(reply: (turn: ChatTurn) => ChatReply) {
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const turn = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatTurn;
      const { tool, text } = reply(turn);
      const message = tool ? { tool_calls: [{ index: 0, id: tool.id, type: "function", function: {
        name: tool.name, arguments: JSON.stringify(tool.arguments),
      } }] } : { content: text };
      if (!turn.stream) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: tool ? "tool_calls" : "stop" }],
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    async close() {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

/** Inspect the fixture's durable intake boundary for fields excluded from the public SDK view. */
export function openEngineConfigFacts(root: string) {
  const db = new Database(join(root, "engine", "engine.db"), { readonly: true, fileMustExist: true });
  const intake = db.prepare(`SELECT a.agent_id, a.parent_agent_id, a.config_request_id,
      CASE WHEN a.parent_agent_id IS NULL THEN json_extract(a.config, '$.agent.context')
        ELSE json_extract(a.config, '$.context') END AS context,
      json_remove(json_extract(a.config, '$.permission'), '$.reviewer.model.api_key', '$.reviewer.model.extra_headers') AS permission,
      (SELECT json_extract(value, '$.permission') FROM json_each(a.config, '$.subagents')
        WHERE json_extract(value, '$.name') = 'researcher') AS researcher_permission
    FROM view_agent a JOIN journal j
      ON j.session_id = a.session_id AND j.agent_id = a.agent_id AND j.seq = a.config_seq
    WHERE a.session_id = ? AND j.type = 'input.received'`);
  const calls = db.prepare(`SELECT agent_id, type, call_id,
      json_extract(content, '$.block_id') AS block_id, json_extract(content, '$.reviewer') AS reviewer,
      json_extract(content, '$.reason.verdict') AS verdict, json_extract(content, '$.outcome') AS outcome,
      CASE WHEN type = 'approval.ended' THEN json_extract(content, '$.reason') END AS conclusion_reason,
      json_extract(content, '$.review.model') AS review_model, json_extract(content, '$.review.risk') AS review_risk,
      json_extract(content, '$.deny_basis.source') AS deny_source, json_extract(content, '$.deny_basis.rule_index') AS rule_index
    FROM journal WHERE session_id = ? AND call_id = ? AND type IN ('approval.started','approval.ended','tool.dispatched','tool.ended')
    ORDER BY agent_id, seq`);
  const firstRunEnd = db.prepare(`SELECT json_extract(ended.content, '$.outcome') AS outcome
    FROM journal ended
    WHERE ended.session_id = ? AND ended.agent_id = ? AND ended.type = 'run.ended'
      AND ended.run_id = (
        SELECT started.run_id FROM journal started
        WHERE started.session_id = ended.session_id AND started.agent_id = ended.agent_id
          AND started.type = 'run.started'
        ORDER BY started.seq LIMIT 1
      )`);
  const decode = (value: string | null) => value === null ? null : JSON.parse(value) as unknown;
  return {
    agents(sessionId: string) {
      return (intake.all(sessionId) as Array<{
        agent_id: string;
        parent_agent_id: string | null;
        config_request_id: string | null;
        context: string | null;
        permission: string | null;
        researcher_permission: string | null;
      }>).map(({ context, permission, researcher_permission, ...agent }) => ({
        ...agent,
        context: decode(context),
        permission: decode(permission),
        researcherPermission: decode(researcher_permission),
      }));
    },
    firstRunOutcome(sessionId: string, agentId: string) {
      return (firstRunEnd.get(sessionId, agentId) as { outcome: string } | undefined)?.outcome;
    },
    calls(sessionId: string, callId: string) {
      return calls.all(sessionId, callId) as Array<{
        agent_id: string; type: string; call_id: string; block_id: string | null; reviewer: string | null;
        verdict: string | null; outcome: string | null; conclusion_reason: string | null;
        review_model: string | null; review_risk: string | null; deny_source: string | null; rule_index: number | null;
      }>;
    },
    close: () => db.close(),
  };
}

export async function waitForEngineFact<T>(description: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 4_000;
  do {
    const fact = await read();
    if (fact !== undefined) return fact;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(`Rust Engine did not commit ${description}`);
}
