/** Actual product MCP HTTP with distinct product/Engine IDs and signed immutable callback scopes. */
import Database from "better-sqlite3";
import express from "express";
import type http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { productCommand } from "../../test-fixtures/product-command";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { fixtureEngineServices } from "../../test-fixtures/engine-services";
import type { EngineContext } from "../services/engine/context";
const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, base: "" }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async original => { const actual = await original<typeof import("../config")>(); return { ...actual, productConfig: { ...actual.productConfig, get hookCallbackBase() { return state.base; } } }; });
import router from "./product-tools";
import { buildProductToolsMcp, verifyProductToolsPrincipal } from "../services/product-tools";
let root: string, server: http.Server, services: ReturnType<typeof fixtureEngineServices>, contexts: EngineContext[];
const question = { title: "Release", questions: [{ id: "target", title: "Target?", type: "single_select", options: ["staging", "prod"] }] };
const owner = { owner_user_id: "alice", authentication_mode: "authenticated_user", principal_epoch: "1" } as const;
const privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "product-tools-scopes-")); state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  services = fixtureEngineServices(state.db, root); contexts = [];
  for (const name of ["a", "b"]) {
    const sid = `product-session-${name}`;
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES (?,'main','alice','','')").run(sid);
    const connection = services.store.create({ owner_user_id: "alice", name, kind: "manual_remote", endpoint: `https://${name}.fixture.test`, product_id: `engine-product-${name}`, product_auth_version: "7", product_key_version: "11", transport_key_revision: "fixture-no-secret-delivery", engine_api_version: "1", client_sdk_version: services.sdk.version, endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-alice", private_key_pem: privateKeyPem });
    services.store.bindSession({ product_session_id: sid, owner_user_id: "alice", connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: "same-engine-session", main_agent_id: "main", binding_revision: "1" });
    contexts.push(services.resolver.resolveForSession(owner, { product_session_id: sid, request_id: "question" }));
  }
  const app = express(); app.use(express.json()); app.use("/api/product-tools/mcp", router); server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve)); state.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); state.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
async function withClient(context: EngineContext | undefined, run: (client: Client, token: string) => Promise<void>) {
  const config = buildProductToolsMcp("alice", context), client = new Client({ name: "scoped-product-tools", version: "1" });
  try { await client.connect(new StreamableHTTPClientTransport(new URL(config.url!), { requestInit: { headers: config.headers! } })); await run(client, config.headers!.Authorization); }
  finally { await client.close(); }
}
const meta = () => ({ session_id: "same-engine-session", agent_id: "main", call_id: "question-call", role: "main", permission: { presence: "attended" } });
it("answers legitimate callbacks for distinct product IDs even when two deployments return the same Engine session ID", async () => {
  for (const context of contexts) await withClient(context, async (client, token) => {
    const result = await client.callTool({ ...productCommand("ask_user_question", question), _meta: meta() });
    expect(result.isError).not.toBe(true);
    const block = (result._meta as { block: Record<string, unknown> }).block;
    expect(Object.keys(block).sort()).toEqual(["deadline_at", "kind", "payload", "timeout_result"]);
    expect({ ...block, deadline_at: null }).toEqual({ kind: "question", payload: question, deadline_at: null,
      timeout_result: "用户在 10 分钟内没有回答，已超时结束。" });
    expect((block.deadline_at as number) - Date.now() / 1000).toBeGreaterThan(9 * 60);
    // The credential is readable text; the binding it names is exactly the caller's own.
    expect(verifyProductToolsPrincipal(token)).toEqual({ owner: "alice", scope: {
      owner_user_id: "alice", connection_id: context.connection.connection_id, product_id: context.connection.product_id,
      product_session_id: context.target.product_session_id, engine_session_id: "same-engine-session" } });
  });
});
it("rejects wrong owner, connection, deployment, product and either session namespace instead of accepting body overrides", async () => {
  await withClient(contexts[0], async client => {
    for (const wrong of [{ owner_user_id: "bob" }, { connection_id: contexts[1].connection.connection_id }, { product_id: contexts[1].connection.product_id }, { product_session_id: "product-session-b" }, { session_id: "product-session-a" }, { engine_session_id: "other-engine-session" }]) {
      const result = await client.callTool({ ...productCommand("ask_user_question", question), _meta: { ...meta(), ...wrong } });
      expect(result.isError).toBe(true); expect(result._meta).toBeUndefined();
    }
  });
});
it("keeps every product tool including questions exclusive to the bound main agent", async () => {
  await withClient(contexts[0], async client => {
    const child = { ...meta(), role: "subagent", agent_id: "child" };
    for (const tool of (await client.listTools()).tools) {
      const result = await client.callTool({ ...productCommand(tool.name === "use" ? "ask_user_question" : "rename_session", tool.name === "use" ? question : { target: "current", title: "not allowed" }), _meta: child });
      expect(result.isError, tool.name).toBe(true);
      expect(result._meta).toBeUndefined();
    }
    for (const identity of [{ ...child, role: "main" }, { ...meta(), role: undefined }, { ...meta(), role: "unknown" }]) {
      const result = await client.callTool({ ...productCommand("ask_user_question", question), _meta: identity });
      expect(result.isError).toBe(true);
      expect(result._meta).toBeUndefined();
    }
    const targetChild = await client.callTool({ ...productCommand("send_message", {
      product_session_id: "product-session-b", agent_id: "child", message: "invalid destination",
    }), _meta: meta() });
    expect(targetChild.isError).toBe(true);
    expect(targetChild.content).toEqual([{ type: "text", text: 'INVALID_ARGUMENT: Unknown field "agent_id". Accepted fields: session_id, product_session_id, target, message, model.' }]);
  });
});
it("does not mint callback authority before binding exists and rejects a callback after its authorized binding disappears", async () => {
  const createContext = services.resolver.resolveForNewSession(owner, { connection_id: contexts[0].connection.connection_id, window_id: "window", selection_revision: "1", request_id: "before-binding" });
  expect(() => buildProductToolsMcp("alice", createContext)).toThrow();
  await withClient(contexts[0], async client => {
    state.db.prepare("DELETE FROM engine_session_bindings WHERE product_session_id='product-session-a'").run();
    const result = await client.callTool({ ...productCommand("ask_user_question", question), _meta: meta() });
    expect(result.isError).toBe(true); expect(result._meta).toBeUndefined();
    expect(() => buildProductToolsMcp("alice", contexts[0])).toThrow();
  });
});
it("issues one identical credential per callback tuple however much time passes, separates other tuples, and never lets catalogue-only credentials suspend a run", async () => {
  const first = buildProductToolsMcp("alice", contexts[0]), now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now + 400 * 24 * 60 * 60 * 1000);
  try {
    // No expiry: a Run that resumes more than a year later carries exactly the same header.
    const second = buildProductToolsMcp("alice", contexts[0]), other = buildProductToolsMcp("alice", contexts[1]);
    expect(second.headers!.Authorization).toBe(first.headers!.Authorization);
    expect(other.headers!.Authorization).not.toBe(first.headers!.Authorization);
    expect(() => verifyProductToolsPrincipal(first.headers!.Authorization)).not.toThrow();
    expect(() => verifyProductToolsPrincipal(first.headers!.Authorization + "x")).toThrow();
  } finally { clock.mockRestore(); }
  await withClient(undefined, async client => {
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["use", "use_with_approval"]);
    const result = await client.callTool({ ...productCommand("ask_user_question", question), _meta: meta() });
    expect(result.isError).toBe(true); expect(result._meta).toBeUndefined();
  });
});

it("searches through each owned binding and never trusts tool arguments to select an account", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at,archived) VALUES (?, 'main', ?, '你好', '', '', ?)")
    .run("foreign-session", "bob", 0);
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at,archived) VALUES (?, 'main', ?, '你好', '', '', ?)")
    .run("archived-session", "alice", 1);
  const search = vi.fn(async (ids: string[]) => ({ hits: [{ session_id: ids[0], item_id: "msg", run_id: "r", kind: "input", snippet: "你好", length: 2, offset: 0, snippet_offset: 0 }] }));
  const get = vi.spyOn(services.clients, "get").mockReturnValue({ searchSessions: search, readSessionTimeline: async () => ({ items: [{ item_id: "msg", input: { text: "你好" } }] }) } as unknown as ReturnType<typeof services.clients.get>);
  try {
    await withClient(contexts[0], async client => {
      const invoke = (args: Record<string, unknown>, role = "main") => client.callTool({ ...productCommand("search_sessions", args), _meta: { ...meta(), role } });
      expect((await invoke({ query: "你好", owner: "bob" })).isError).toBe(true);
      expect((await invoke({ query: "你好" }, "subagent")).isError).toBe(true);
      expect(search).not.toHaveBeenCalled();
      const result = await invoke({ query: "你好" });
      expect(result.isError).not.toBe(true);
      expect(search).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(result.content)).toContain("product-session-a");
      expect(JSON.stringify(result.content)).toContain("product-session-b");
      expect(JSON.stringify(result.content)).not.toContain("same-engine-session");
      for (const id of ["foreign-session", "archived-session"]) {
        expect(JSON.stringify(result.content)).not.toContain(id);
        for (const name of ["read_session", "send_message", "rename_session", "list_pending_requests"]) {
          const args = { session_id: id, ...(name === "send_message" ? { message: "probe" } : name === "rename_session" ? { title: "Probe" } : {}) };
          expect((await client.callTool({ ...productCommand(name, args), _meta: meta() })).isError).toBe(true);
        }
      }
      expect(get).toHaveBeenCalledTimes(2);
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("reads complete older runs and continues within a long Unicode message without dropping text", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  const text = "a".repeat(3999) + "🌿" + "尾巴";
  const answer = { kind: "assistant_message", run_id: "old", item_id: "long", text };
  const read = vi.fn(async (id: string, options: { before?: string; run_id?: string }) => {
    expect(id).toBe("same-engine-session");
    if (options.run_id === "old") return { items: [answer, { ...answer, item_id: "end", text: "done" }] };
    if (options.before === "older") return { before: null, items: [{ kind: "run", run_id: "old" }, { ...answer, item_id: "end", text: "done" }] };
    return { snapshot: { activity: "idle" }, before: "older", items: [{ ...answer, item_id: "recent", run_id: "new", text: "recent" }] };
  });
  const get = vi.spyOn(services.clients, "get").mockReturnValue({ readSessionTimeline: read } as unknown as ReturnType<typeof services.clients.get>);
  try {
    await withClient(contexts[0], async client => {
      const invoke = (args: Record<string, unknown>) => client.callTool({ ...productCommand("read_session", args), _meta: meta() });
      const page = async (args: Record<string, unknown>) => {
        const result = await invoke(args);
        expect(result.isError).not.toBe(true);
        return JSON.parse((result.content as Array<{text:string}>)[0].text);
      };
      const target = { session_id: "product-session-a" };
      expect((await invoke({ ...target, limit: 0 })).isError).toBe(true);
      const latest = await page({ ...target, limit: 1, max_chars: 4000 });
      expect(latest.next).toEqual({ cursor: expect.any(String) });
      expect(JSON.stringify(latest).split(target.session_id)).toHaveLength(2);
      expect(await invoke({ ...target, ...latest.next })).toMatchObject({ isError: true, content: [{ text:
        'INVALID_ARGUMENT: "cursor" continues a reference read, so it cannot be combined with "session_id". Pass the cursor alone or with "max_chars".' }] });
      await withClient(contexts[1], async other => {
        const response = await other.callTool({ ...productCommand("read_session", latest.next), _meta: meta() });
        expect(response).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^REFERENCE_EXPIRED: \S/) }] });
      });
      const first = await page(latest.next);
      expect(first.messages[0].text).toBe("a".repeat(3999) + "🌿");
      expect(first.next.cursor).not.toBe(latest.next.cursor);
      const last = await page(first.next);
      expect(last.messages.map((m: { text: string }) => m.text)).toEqual(["尾巴", "done"]);
      expect(last).not.toHaveProperty("next");
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("names the offending field instead of returning a bare error code, so a rejection is actionable", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  const get = vi.spyOn(services.clients, "get").mockReturnValue({ readSessionTimeline: async () => ({ items: [], before: null }) } as unknown as ReturnType<typeof services.clients.get>);
  try {
    await withClient(contexts[0], async client => {
      const errorText = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ ...productCommand(name, args), _meta: meta() });
        expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
        const text = (result.content as Array<{ text: string }>)[0].text;
        // A code alone forces the model to guess: every rejection states the code and the reason.
        expect(text, JSON.stringify(args)).toMatch(/^[A-Z_]+: \S/);
        return text;
      };
      expect(await errorText("read_session", { session_id: "product-session-a", limit: 0 })).toContain('"limit" must be at least 1');
      expect(await errorText("read_session", { session_id: "product-session-a", max_chars: 20000 })).toContain('"max_chars" must be at most 16000');
      expect(await errorText("read_session", { session_id: "product-session-a", unknown_field: 1 })).toContain('Unknown field "unknown_field"');
      expect(await errorText("read_session", { target: "current", product_session_id: "product-session-a" }))
        .toBe('INVALID_ARGUMENT: Give exactly one session target; received "product_session_id" and "target". Keep "product_session_id" when the product ID is known, or "target": "current" for this session.');
      expect(await errorText("read_session", {})).toContain("Name exactly one session target");
      expect(await errorText("read_session", { target: "current", include_messages: false, limit: 2 }))
        .toContain('"include_messages": false returns product metadata alone, so "limit" cannot be combined with it');
      expect(await errorText("send_message", { product_session_id: "product-session-a", message: "probe", permission: "full_access" }))
        .toContain('Unknown field "permission"');
      // For optional fields, null is the field omitted: the call succeeds exactly as if they had been left out,
      // so a model's "null for not applicable" costs it nothing.
      const optionalNulls = await client.callTool({ ...productCommand("read_session", { session_id: "product-session-a", agent_id: null, limit: null }), _meta: meta() });
      expect(optionalNulls.isError, JSON.stringify(optionalNulls.content)).not.toBe(true);
      // The values a model is most likely to get wrong are accepted: an optional field sent as null rather than
      // omitted, an allowed permission name, and a model by display name.
      const created = await client.callTool({ ...productCommand("create_session", { title: "T", model: "GLM-5.4:high", message: "M", project_id: "project-not-owned", permission: "full_access" }), _meta: meta() });
      expect(JSON.stringify(created.content)).toContain("NOT_FOUND");
      expect(await errorText("create_session", { title: "T", model: "qm", message: "M" })).toContain("Missing the required field \"project_id\"");
      // A model writes null for a field it does not use. For a required field that is the field missing, and the
      // reason says so.
      expect(await errorText("create_session", { title: "T", model: "qm", message: "M", project_id: null }))
        .toContain('Missing the required field "project_id": it was given as null, but a value is required.');
      expect(await errorText("list_pending_requests", { product_session_id: "product-session-a", offset: 32 }))
        .toContain('"offset" cannot be combined with a session target');
      expect(await errorText("answer_question", { product_session_id: "product-session-b", agent_id: "main", block_id: "b", answers: [] }))
        .toContain('"answers" must be a non-empty array');
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("resolves the caller's own Engine ID only through its signed binding and fails closed on product ID collisions", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  const read = vi.fn(async () => ({ items: [], before: null }));
  const get = vi.spyOn(services.clients, "get").mockReturnValue({ readSessionTimeline: read } as unknown as ReturnType<typeof services.clients.get>);
  try {
    await withClient(contexts[0], async client => {
      const invoke = (args: Record<string, unknown>, name = "read_session") => client.callTool({ ...productCommand(name, args), _meta: meta() });
      const engineId = meta().session_id;
      const ambiguous = await invoke({ session_id: engineId });
      expect(ambiguous.isError).toBe(true);
      expect(JSON.stringify(ambiguous.content)).toContain("product-session-a");
      expect(JSON.stringify(ambiguous.content)).toContain("product-session-b");
      state.db.prepare("UPDATE sessions SET archived=1 WHERE id='product-session-b'").run();
      state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES('another-session','main','alice','','')").run();
      services.store.bindSession({ product_session_id: "another-session", owner_user_id: "alice", connection_id: contexts[1].connection.connection_id,
        product_id: contexts[1].connection.product_id, engine_session_id: "b-unique", main_agent_id: "main", binding_revision: "1" });
      expect(JSON.stringify((await invoke({ session_id: engineId })).content)).toContain("product-session-a");
      expect(JSON.stringify((await invoke({ session_id: "b-unique" })).content)).toContain("another-session");
      state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES(?,'main','alice','','')").run(engineId);
      services.store.bindSession({ product_session_id: engineId, owner_user_id: "alice", connection_id: contexts[1].connection.connection_id,
        product_id: contexts[1].connection.product_id, engine_session_id: "different-engine-id", main_agent_id: "main", binding_revision: "1" });
      expect((await invoke({ session_id: engineId })).isError).toBe(true);
      expect((await invoke({ session_id: engineId, message: "never deliver" }, "send_message")).isError).toBe(true);
      expect((await invoke({ target: "current", session_id: "product-session-b" })).isError).toBe(true);
      expect(get).toHaveBeenCalledTimes(2);
      expect(JSON.stringify((await invoke({ target: "current" })).content)).toContain("product-session-a");
      await invoke({ product_session_id: engineId });
      expect(read).toHaveBeenLastCalledWith("different-engine-id", expect.anything());
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("answers current project and workspace from the owner directory without reading messages or contacting an Engine", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  const get = vi.spyOn(services.clients, "get");
  try {
    state.db.prepare("INSERT INTO projects(id,owner_user_id,title,created_at,updated_at) VALUES('p','alice','Design','','')").run();
    state.db.prepare("UPDATE sessions SET project_id='p', active_workspace_id='w', workspaces=? WHERE id='product-session-a'")
      .run(JSON.stringify([{ id: "w", device_id: "local", path: "/design", name: "Source" }]));
    await withClient(contexts[0], async client => {
      const lookup = async () => {
        const reply = await client.callTool({ ...productCommand("read_session", { target: "current", include_messages: false }), _meta: meta() });
        expect(reply.isError).not.toBe(true);
        return JSON.parse((reply.content as Array<{ text: string }>)[0].text);
      };
      const info = await lookup();
      expect(info).toMatchObject({ session_id: "product-session-a", project_id: "p", project_title: "Design",
        connection_id: contexts[0].connection.connection_id, active_workspace_id: "w", workspaces: [{ id: "w", path: "/design" }] });
      expect(info).not.toHaveProperty("messages");
      state.db.prepare("UPDATE sessions SET project_id=NULL WHERE id='product-session-a'").run();
      expect(await lookup()).toMatchObject({ project_id: null, project_title: null, active_workspace_id: "w" });
      expect(get).not.toHaveBeenCalled();
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("routes decisions to the exact other session and agent, checking pending state on every call", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  const target = { product_session_id: "product-session-b" };
  const approval = { agent_id: "child-1", block_id: "approve-1", call_id: "edit", run_id: "child-run", kind: "approval",
    request: { tool: { name: "Edit", title: "Edit", arguments: { path: "note.md" } }, why_text: "outside workspace" } };
  const panel = { ...question, questions: [...question.questions, { id: "checks", type: "multi_select", title: "Checks", options: ["build", "test"] }, { id: "description", title: "Details", type: "text" }] };
  const ask = { agent_id: "child-2", block_id: "ask-1", call_id: "ask", run_id: "run2", kind: "wait", block: { kind: "question", payload: panel } };
  const other = { ...ask, block_id: "other", block: { kind: "other", payload: panel } };
  const pending = [approval, ask, other];
  const respond = vi.fn(async ({ block_id }: { block_id: string }) => {
    const index = pending.findIndex(row => row.block_id === block_id);
    if (index === -1) throw new Error("unexpected reply");
    pending.splice(index, 1);
    return { block_id, status: "recorded" };
  });
  const get = vi.spyOn(services.clients, "get").mockImplementation(context => {
    expect(context.connection.connection_id).toBe(contexts[1].connection.connection_id);
    return {
      readSessionTimeline: async () => ({ snapshot: { main_agent_id: "main", pending_blocks: pending } }),
      respondToSessionBlock: respond,
    } as unknown as ReturnType<typeof services.clients.get>;
  });
  try {
    await withClient(contexts[0], async client => {
      const invoke = (name: string, args: Record<string, unknown>) => client.callTool({ ...productCommand(name, args), _meta: meta() });
      const coord = { ...target, agent_id: approval.agent_id, block_id: approval.block_id };
      const decision = { ...coord, decision: "rejected", reason: "Keep the file" };
      const answers = [{ id: "target", answer: "prod" }, { id: "checks", answer: ["build", "test"] }, { id: "description", answer: "Ready" }];
      const reply = { ...target, agent_id: ask.agent_id, block_id: ask.block_id, answers };
      const list = await invoke("list_pending_requests", target);
      expect(list.isError).not.toBe(true);
      const details = JSON.parse((list.content as Array<{ text: string }>)[0].text);
      expect(details.session_id).toBe(target.product_session_id);
      expect(details.items).toEqual([
        { agent_id: approval.agent_id, block_id: approval.block_id, role: "subagent", kind: "approval", request: approval.request },
        { agent_id: ask.agent_id, block_id: ask.block_id, role: "subagent", kind: "question", question: panel },
      ]);
      for (const bad of [{ ...decision, agent_id: "main" }, { ...decision, product_session_id: "product-session-a" },
        { ...decision, product_session_id: "missing" }, { ...decision, decision: "approved", reason: "unexpected" },
        { ...decision, block_id: ask.block_id, agent_id: ask.agent_id }]) {
        expect((await invoke("resolve_approval", bad)).isError).toBe(true);
      }
      for (const invalid of [{ ...reply, block_id: other.block_id }, { ...reply, answers: [] },
        { ...reply, answers: [answers[0], answers[0], answers[2]] }, { ...reply, answers: [answers[0], { id: "checks", answer: "build" }, answers[2]] },
        { ...reply, answers: [{ id: "wrong", answer: "OK" }, ...answers.slice(1)] }]) {
        expect((await invoke("answer_question", invalid)).isError).toBe(true);
      }
      expect(respond).not.toHaveBeenCalled();
      expect((await invoke("resolve_approval", decision)).isError).not.toBe(true);
      expect((await invoke("resolve_approval", decision)).isError).toBe(true);
      expect((await invoke("answer_question", { ...reply, answers: [...answers].reverse() })).isError).not.toBe(true);
      expect(respond.mock.calls).toEqual([
        [{ session_id: "same-engine-session", block_id: approval.block_id, response: { kind: "approval", decision: "rejected", reason: "Keep the file" } }],
        [{ session_id: "same-engine-session", block_id: ask.block_id, response: { kind: "tool_result", outcome: "resolved", content: JSON.stringify({ answers }) } }],
      ]);
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("renames current and cross-engine sessions through the product catalog without changing activity", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  const { sessionCatalogVersion } = await import("../db/session-catalog");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  const revision = () => sessionCatalogVersion(state.db, "alice").catalog_version;
  const before = revision();
  try {
    await withClient(contexts[0], async client => {
      const rename = (args: Record<string, unknown>) => client.callTool({ ...productCommand("rename_session", args), _meta: meta() });
      expect((await rename({ session_id: "same-engine-session", title: "Ambiguous" })).isError).toBe(true);
      expect((await rename({ target: "current", title: "@file[example]" })).isError).toBe(true);
      expect(revision()).toEqual(before);
      const current = await rename({ target: "current", title: "  主控   会话 " });
      expect(current.isError).not.toBe(true);
      expect(revision()).not.toEqual(before);
      const args = { product_session_id: "product-session-b", title: "进度 [doc](file:///tmp/doc) 汇总" };
      const updated = await rename(args);
      expect(updated.isError).not.toBe(true);
      expect(JSON.parse((updated.content as Array<{ text: string }>)[0].text)).toMatchObject({ session_id: args.product_session_id, title: "进度 汇总" });
      const committed = revision();
      expect((await rename(args)).isError).not.toBe(true);
      expect(revision()).toBe(committed);
      expect(state.db.prepare("SELECT title, updated_at FROM sessions ORDER BY id").all()).toEqual([
        { title: "主控 会话", updated_at: "" }, { title: "进度 汇总", updated_at: "" },
      ]);
    });
  } finally { installEngineBackendServicesForTests(undefined); }
});

it("lists a bounded child directory per session and preserves its agent through every read cursor", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  const child = { agent_id: "child-one", name: "reviewer", label: "Review", status: "running", suspended: true, awaits_product: true,
    run_id: "one", last_title: "Check", last_outcome: null, result_preview: "" };
  const directory = vi.fn(async (_id: string, options: { after?: string }) => options.after === "page2"
    ? { items: [{ ...child, agent_id: "child-two", status: "idle", last_outcome: "completed", result_preview: "Done" }], after: null }
    : { items: [child], after: "page2" });
  const read = vi.fn(async (_id: string, options: { agent_id?: string; before?: string; run_id?: string }) => {
    if (options.run_id) return { items: [{ item_id: "answer", kind: "assistant_message", text: "🌿Done" }] };
    if (options.before) return { items: [{ kind: "run", run_id: "one" }], before: null };
    return { snapshot: { activity: "running" }, items: [], before: "older" };
  });
  const get = vi.spyOn(services.clients, "get").mockImplementation(context => ({
    readSessionSubagents: context.connection.name === "b" ? directory : async () => { throw new Error("offline"); },
    readSessionTimeline: read,
  }) as unknown as ReturnType<typeof services.clients.get>);
  try {
    await withClient(contexts[0], async client => {
      const invoke = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ ...productCommand(name, args), _meta: meta() });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return JSON.parse((result.content as Array<{ text: string }>)[0].text);
      };
      const { items } = await invoke("list_sessions", {});
      expect(items).toMatchObject([
        { session_id: "product-session-a", subagents: null },
        { session_id: "product-session-b", subagents: [{ agent_id: "child-one", name: "reviewer", status: "running", awaits_product: true }] },
      ]);
      const next = items[1].subagents_next;
      expect(next).toEqual({ after: "page2", limit: 5 });
      const rest = await invoke("list_session_subagents", { product_session_id: items[1].session_id, ...next });
      expect(rest).toMatchObject({ items: [{ agent_id: "child-two", last_outcome: "completed", result_preview: "Done" }] });
      expect(rest).not.toHaveProperty("next");
      expect(rest.items[0]).not.toHaveProperty("run_id");
      const first = await invoke("read_session", { product_session_id: items[1].session_id, agent_id: child.agent_id, max_chars: 1 });
      expect(first.next).toEqual({ cursor: expect.any(String) });
      const second = await invoke("read_session", first.next);
      expect(second.messages[0].text).toBe("🌿");
      expect(second.next).toEqual({ cursor: expect.any(String) });
      expect((await invoke("read_session", second.next)).messages[0].text).toBe("D");
      for (const [id, options] of read.mock.calls) {
        expect(id).toBe("same-engine-session");
        expect(options.agent_id).toBe(child.agent_id);
      }
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("interrupts the observed main run or a specific child on the selected engine and never substitutes a newer run", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  let activeRun = "old";
  const stopMain = vi.fn(async ({ run_id }: { run_id: string }) => ({ run_id, status: run_id === "active" ? "accepted" : "not_active" }));
  const stopChild = vi.fn(async (_id: string, agent_id: string) => ({ status: "stopping", agent_id }));
  const get = vi.spyOn(services.clients, "get").mockImplementation(context => {
    expect(context.connection.connection_id).toBe(contexts[1].connection.connection_id);
    return { stopSessionRun: stopMain, stopSubagent: stopChild, readSessionTimeline: async () => ({
      items: [], before: null, snapshot: { main_agent_id: "main", activity: "running", agents: [{ agent_id: "main", status: "running", run_id: activeRun }] },
    }) } as unknown as ReturnType<typeof services.clients.get>;
  });
  try {
    await withClient(contexts[0], async client => {
      const target = { product_session_id: "product-session-b" };
      const invoke = (name: string, args: Record<string, unknown>) => client.callTool({ ...productCommand(name, args), _meta: meta() });
      const call = async (name: string, args: Record<string, unknown>) => {
        const answer = await invoke(name, args);
        expect(answer.isError).not.toBe(true);
        return JSON.parse((answer.content as Array<{ text: string }>)[0].text);
      };
      const old = await call("read_session", target);
      activeRun = "active";
      const read = await call("read_session", target);
      expect(read).toEqual({ presentation: { type: "app_command", command: "read_session", status: "done" }, session_id: target.product_session_id, title: "", messages: [], status: "running", interrupt_ref: expect.any(String) });
      expect(old.interrupt_ref).not.toBe(read.interrupt_ref);
      expect((await invoke("read_session", { cursor: read.interrupt_ref })).isError).toBe(true);
      expect((await invoke("interrupt_session", target)).isError).toBe(true);
      expect((await invoke("interrupt_subagent", { ...target, agent_id: "main" })).isError).toBe(true);
      expect((await invoke("interrupt_session", { target: "current", interrupt_ref: read.interrupt_ref })).isError).toBe(true);
      expect(await call("interrupt_session", { ...target, interrupt_ref: old.interrupt_ref })).toEqual({ session_id: target.product_session_id, status: "not_active", presentation: { type: "app_command", command: "interrupt_session", status: "done" } });
      expect(await call("interrupt_session", { ...target, interrupt_ref: read.interrupt_ref })).toMatchObject({ status: "accepted" });
      expect(await call("interrupt_subagent", { ...target, agent_id: "child-1" })).toMatchObject({ agent_id: "child-1", status: "stopping" });
      expect(stopMain.mock.calls).toEqual([[{ session_id: "same-engine-session", run_id: "old" }], [{ session_id: "same-engine-session", run_id: "active" }]]);
      expect(stopChild.mock.calls).toEqual([["same-engine-session", "child-1"]]);
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("keeps sides out of discovery and resolves explicit product and engine identities", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  const host = "product-session-a", side = "side-session";
  const binding = services.store.session("alice", host)!;
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES (?, 'main','alice','Side note','','')").run(side);
  services.store.bindSession({ ...binding, product_session_id: side, engine_session_id: "side-engine" });
  state.db.prepare("INSERT INTO session_side_chats VALUES (?, 'alice', ?, 'active', 'now')").run(side, host);
  const get = vi.spyOn(services.clients, "get").mockReturnValue({ readSessionSubagents: async () => ({ items: [], after: null }) } as unknown as ReturnType<typeof services.clients.get>);
  try {
    await withClient(contexts[0], async client => {
      const invoke = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ ...productCommand(name, args), _meta: meta() });
        expect(result.isError).not.toBe(true);
        return JSON.parse((result.content as Array<{ text: string }>)[0].text);
      };
      const page = await invoke("list_sessions", {});
      expect(page.items.map((row: { session_id: string }) => row.session_id)).toEqual([host, "product-session-b"]);
      expect(page.items[0]).not.toHaveProperty("side_chats");
      expect(await invoke("read_session", { session_id: "side-engine", include_messages: false }))
        .toMatchObject({ session_id: side, side_chat_host_id: host });
      state.db.prepare("UPDATE sessions SET archived=1 WHERE id=?").run(host);
      expect((await client.callTool({ ...productCommand("read_session", { product_session_id: side, include_messages: false }), _meta: meta() })).isError).toBe(true);
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("gives the agent conversation text without card coordinates or repeated session IDs", async () => {
  const { installEngineBackendServicesForTests } = await import("../services/engine/backend-context");
  installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
  const source = { kind: "anywhere_code", session_id: "side-source", agent_id: "sender", private_extra: "omit" };
  const get = vi.spyOn(services.clients, "get").mockReturnValue({ readSessionTimeline: async () => ({
    snapshot: { main_agent_id: "main", activity: "idle", agents: [{ agent_id: "main", status: "idle" }] }, before: null,
    items: [
      { kind: "input", item_id: "card:1", run_id: "r-1", input: { text: "hello" } },
      { kind: "assistant_message", item_id: "card:2", run_id: "r-1", text: "hi" },
      ...[3, 4].map(i => ({ kind: "input", item_id: `card:${i}`, run_id: "r-2", input: { text: `note ${i}` }, metadata: { anywhere_source: source } })),
    ],
  }) } as unknown as ReturnType<typeof services.clients.get>);
  try {
    await withClient(contexts[0], async client => {
      const reply = await client.callTool({ ...productCommand("read_session", { target: "current" }), _meta: meta() });
      expect(JSON.parse((reply.content as Array<{text:string}>)[0].text)).toEqual({
        presentation: { type: "app_command", command: "read_session", status: "done" },
        session_id: "product-session-a", title: "", status: "idle", sources: { s1: "side-source" },
        messages: [{ kind: "input", text: "hello" }, { kind: "assistant_message", text: "hi" },
          { kind: "input", text: "note 3", from: "s1" }, { kind: "input", text: "note 4", from: "s1" }],
      });
    });
  } finally { get.mockRestore(); installEngineBackendServicesForTests(undefined); }
});

it("lists only variable metadata and parks attended forms without accepting values from the model", async () => {
  state.db.prepare("INSERT INTO agent_exec_env_settings(owner_user_id,public_env_json,updated_at) VALUES(?,?,?)")
    .run("alice", JSON.stringify({ EXISTING: { secret: false, value: "synthetic-private-setting" } }), "now");
  await withClient(contexts[0], async client => {
    const identity = { ...meta(), run_id: "run-env" };
    const listed = await client.callTool({ ...productCommand("list_environment_variables", {}), _meta: identity });
    expect(JSON.stringify(listed)).toContain("EXISTING");
    expect(JSON.stringify(listed)).not.toContain("synthetic-private-setting");
    const request = { scope: "public", keys: ["EXISTING", "NEW_KEY"] };
    const call = (args: Record<string, unknown>, presence = "attended") => client.callTool({ ...productCommand("request_environment_variables", args), _meta: { ...identity, permission: { presence } } });
    expect((await call(request))._meta).toMatchObject({ outcome: "suspended", block: { kind: "question", payload: { ...request, form: "environment", replacing: ["EXISTING"] } } });
    for (const bad of [{ ...request, value: "x" }, { ...request, keys: ["X", "X"] }, { ...request, device_id: "local" }, { scope: "device", keys: ["X"] }]) {
      expect((await call(bad)).isError).toBe(true);
    }
    expect((await call(request, "unattended")).isError).toBe(true);
  });
});

it("limits environment lists and forms to the signed session's current workspace devices", async () => {
  const setWorkspaces = state.db.prepare("UPDATE sessions SET workspaces=? WHERE id=?");
  for (const id of ["one", "two", "unselected"]) {
    state.db.prepare("INSERT INTO devices(id,owner_user_id,device_id,name,type,created_at,updated_at) VALUES(?, 'alice', ?, ?, 'http', '', '')").run(id, id, id);
    state.db.prepare("INSERT INTO device_exec_env(owner_user_id,device_id,env_json,updated_at) VALUES('alice',?,?, '')")
      .run(id, JSON.stringify({ [id.toUpperCase()]: { secret: false, value: "synthetic-setting" } }));
  }
  const selection = ["one", "two", "one"].map((device_id, i) => ({ device_id, id: `w${i}`, path: `/work/${i}` }));
  setWorkspaces.run(JSON.stringify(selection), "product-session-a");
  setWorkspaces.run(JSON.stringify([{ id: "w", device_id: "unselected", path: "/other" }]), "product-session-b");
  const identity = { ...meta(), run_id: "run-env", workspace: { device: "unselected" } };
  const list = async (client: Client) => {
    const result = await client.callTool({ ...productCommand("list_environment_variables", {}), _meta: identity });
    expect(result.isError).not.toBe(true);
    const response = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(response.presentation).toEqual({ type: "environment_list", command: "list_environment_variables", status: "done" });
    return response.data;
  };
  const item = (id: string) => ({ device_id: id, variables: [{ key: id.toUpperCase(), encrypted: false }] });
  await withClient(contexts[0], async client => {
    const request = (device_id: string) => client.callTool({ ...productCommand("request_environment_variables", { scope: "device", device_id, keys: [device_id.toUpperCase()] }), _meta: identity });
    const result = await list(client);
    expect(result.devices).toHaveLength(2);
    expect(result.devices).toEqual(expect.arrayContaining([item("one"), item("two")]));
    expect((await request("two"))._meta).toMatchObject({ outcome: "suspended", block: { payload: { replacing: ["TWO"] } } });
    const denied = await request("unselected");
    expect(denied.isError).toBe(true);
    expect(denied._meta).toBeUndefined();
    setWorkspaces.run("[]", "product-session-a");
    expect(await list(client)).toEqual({ public: [], devices: [] });
    expect((await request("two")).isError).toBe(true);
  });
  await withClient(contexts[1], async client => {
    expect(await list(client)).toEqual({ public: [], devices: [item("unselected")] });
  });
});

it("a question and a key form suspend with a deadline and the sentence the model is told on timeout", async () => {
  await withClient(contexts[0], async client => {
    const before = Date.now();
    const question = await client.callTool({ ...productCommand("ask_user_question", {
      title: "Scope", questions: [{ id: "scope", title: "Which files?", type: "text" }],
    }), _meta: meta() });
    const form = await client.callTool({ ...productCommand("request_environment_variables", { scope: "public", keys: ["TOKEN"] }),
      _meta: { ...meta(), run_id: "run-env" } });
    for (const [result, kind] of [[question, "question"], [form, "environment"]] as const) {
      const block = (result._meta as { outcome: string; block: Record<string, unknown> }).block;
      // TL-10: the product is the one that says how long it waits and what a timeout says.
      expect(result._meta).toMatchObject({ outcome: "suspended" });
      expect(block.timeout_result).toBe("用户在 10 分钟内没有回答，已超时结束。");
      const deadlineAt = block.deadline_at as number;
      expect(typeof deadlineAt).toBe("number");
      // Ten minutes from now, on the engine's clock basis (epoch seconds); tolerant of the call's own latency.
      expect(deadlineAt - before / 1000).toBeGreaterThan(9 * 60);
      expect(deadlineAt - before / 1000).toBeLessThan(10 * 60 + 30);
      // The engine reads only deadline_at and timeout_result; the form itself is untouched.
      expect(block.kind).toBe("question");
      expect((block.payload as Record<string, unknown>).form ?? kind).toBe(kind);
    }
    // The key form's proof covers exactly what it signed: adding the two engine-read fields must not
    // change the payload the proof is computed over, or the later confirmation would be refused.
    const payload = (form._meta as { block: { payload: Record<string, unknown> } }).block.payload;
    expect(payload).not.toHaveProperty("deadline_at");
    expect(payload).not.toHaveProperty("timeout_result");
  });
});
