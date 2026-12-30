import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deviceFileUri } from "@anywhere-x/engine-sdk";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { resourceDeviceFixture, closeResourceDeviceFixtures } from "../../test-fixtures/resource-device";

// Every real model declares thinking tiers, and a run names one.
const FIXTURE_TIERS = JSON.stringify({ thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }] } });

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database,
  openWorkspace: vi.fn<(deviceId: string, owner: string, root: string) => void>(),
  client: {
    // Ordinary creation goes through the same-generation create (createSessionNext); the receipt must echo the
    // request's request_id / main_agent_id or the facade refuses it (ENGINE_PROTOCOL).
    createSessionNext: vi.fn(async (body: Record<string, unknown>) => ({ request_id: body.request_id, session_id: "created", main_agent_id: body.main_agent_id, status: "created" })),
    // Ordinary sessions now submit through the same-generation input entry; the SDK requires an `accepted`
    // receipt echoing the request_id (it throws ProtocolError otherwise), which the stub honours.
    submitSessionInput: vi.fn(async (body: Record<string, unknown>) => ({ request_id: body.request_id, status: "accepted" })),
    rewindSessionFromCheckpoint: vi.fn(async (body: { session_id: string; request_id: string }) => ({
      status: "rewound", session_id: body.session_id, request_id: body.request_id,
    })),
    readSessionInput: vi.fn(async (_sessionId: string, requestId: string) => ({ status: "queued", request_id: requestId })),
  },
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
/**
 * The config ordinary sessions send now travels through `submitSessionInput` in the same-generation shape
 * (agent / models / permission + devices / workspaces / mcps / subagents). These tests assert the ASSEMBLER's
 * output (skills, tools, subagents, devices, workspaces, mcps), so read the same-generation request and lift the
 * `agent` section back to the top level — the assertion keys below keep their original meaning unchanged.
 */
function sentConfig(index: number): Record<string, unknown> {
  const sent = state.client.submitSessionInput.mock.calls[index]?.[0] as { config: Record<string, unknown> } | undefined;
  if (!sent) throw new Error(`no same-generation submission #${index}; calls=${state.client.submitSessionInput.mock.calls.length}`);
  const { agent, ...rest } = sent.config as { agent?: Record<string, unknown> } & Record<string, unknown>;
  return { ...rest, ...(agent ?? {}) };
}
vi.mock("../services/engine/connection", async () => {
  const { requestEngineClient } = await import("../services/engine/request-context");
  return { getClient: () => requestEngineClient() ?? state.client, EngineNotRegisteredError: class extends Error {} };
});
vi.mock("../services/engine/request-context", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/engine/request-context")>();
  const context = { connection: { kind: "builtin_local", endpoint: "http://127.0.0.1:18221" }, principal: { owner_user_id: "local-user" }, target: { scope: "agent_session", product_session_id: "s", engine_session_id: "s", main_agent_id: "agent_default", connection_id: "fixture", product_id: "fixture", binding_revision: "1" } };
  return { ...actual, currentEngineRequest: () => actual.currentEngineRequest() ?? ({ context, principal: context.principal, sessions: new Map() }) };
});
vi.mock("../services/product-tools-scope", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/product-tools-scope")>();
  return { ...actual, captureProductToolsScope: () => undefined };
});
vi.mock("../services/engine/seal", () => ({ sealSecret: async (value: string) => ({ $enc: `fixture(${value})` }) }));
let root: string;
vi.mock("../services/device-runtime-client", () => ({
  connectProductDevice: (deviceId: string, userId: string, deviceRoot: string, intent: { authorizationContextId: string }) => {
    expect(userId).toBe("local-user");
    state.openWorkspace(deviceId, userId, deviceRoot);
    if (deviceId === "remote") throw Object.assign(new Error("fixture remote is offline"), { code: "DEVICE_UNAVAILABLE" });
    return resourceDeviceFixture({ deviceId, ownerUserId: userId, root: deviceRoot, home: root, authorizationContextId: intent.authorizationContextId });
  },
}));
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-resource-route-")); vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", root); vi.stubEnv("ANYWHERE_GLOBAL_HOME", root); vi.stubEnv("HOME", root); vi.stubEnv("USERPROFILE", root); vi.resetModules(); vi.clearAllMocks(); state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL); });
afterEach(async () => { await closeResourceDeviceFixtures(); state.db.close(); vi.unstubAllEnvs(); vi.resetModules(); fs.rmSync(root, { recursive: true, force: true }); });

async function createBoundChatApp() {
  state.db.prepare("INSERT INTO agents(id,name,description,is_default,created_at,updated_at) VALUES('agent_default','Main','Main',1,'now','now')").run();
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES('s','agent_default','local-user','now','now')").run();
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,created_at,updated_at) VALUES('p','local-user','P','openai','fixture','now','now')").run();
    state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,context_size,created_at,updated_at,definition) VALUES('m','local-user','p','sample',200000,'now','now',?)").run(FIXTURE_TIERS);
  const { fixtureEngineServices } = await import("../../test-fixtures/engine-services");
  const { createEngineSessionContextMiddleware } = await import("./engine-session-context");
  const services = fixtureEngineServices(state.db, root);
  const engine = services.store.create({ owner_user_id: "local-user", name: "Fixture engine", kind: "builtin_local",
    endpoint: "http://127.0.0.1:18221", product_id: "fixture", product_auth_version: "1", product_key_version: "1",
    engine_api_version: "1", client_sdk_version: "1", endpoint_policy: "trusted_host_loopback", principal_scope: "user",
    engine_subject: "local-user", transport_key_revision: "1", private_key_pem: "resource-fixture" });
  services.store.bindSession({ owner_user_id: "local-user", product_session_id: "s", connection_id: engine.connection_id,
    product_id: engine.product_id, engine_session_id: "bound-s", main_agent_id: "agent_default", binding_revision: "1" });
  vi.spyOn(services.clients, "get").mockReturnValue(state.client as unknown as ReturnType<typeof services.clients.get>);
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), (await import("./sessions")).default);
  return app;
}

it("submits regular compaction by kind with the bound session, original request ID and exact instruction", async () => {
  const app = await createBoundChatApp();

  for (const [requestId, instruction, expected] of [
    ["compact-1", "  keep the decisions  ", "  keep the decisions  "],
    ["compact-2", "", ""],
    ["compact-3", undefined, "fallback body"],
  ] as const) {
    const response = await request(app).post("/api/sessions/chat").send({
      session_id: "s", model_id: "m", thinking: "high", request_id: requestId, content: "fallback body",
      command: { name: "compact", instruction },
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "delivered", request_id: requestId });
    expect(state.client.submitSessionInput).toHaveBeenLastCalledWith({
      session_id: "bound-s",
      request_id: requestId,
      input: { kind: "compact", instruction: expected },
      config: expect.objectContaining({
        agent: expect.objectContaining({ model_policy: expect.objectContaining({ model_id: "m" }) }),
        models: [expect.objectContaining({ id: "m" })],
        permission: expect.any(Object),
      }),
    });
  }
  expect(state.client.submitSessionInput).toHaveBeenCalledTimes(3);

  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES('host','agent_default','local-user','now','now')").run();
  state.db.prepare("INSERT INTO session_side_chats(side_session_id,owner_user_id,host_session_id,state,created_at) VALUES('s','local-user','host','active','now')").run();
  await request(app).post("/api/sessions/chat").send({
    session_id: "s", model_id: "m", thinking: "high", request_id: "side-compact", content: "fallback body",
    command: { name: "compact", instruction: "" },
  }).expect(200);
  expect(state.client.submitSessionInput).toHaveBeenCalledTimes(4);
  expect(state.client.submitSessionInput).toHaveBeenLastCalledWith(expect.objectContaining({
    session_id: "bound-s", request_id: "side-compact", input: { kind: "compact", instruction: "" },
  }));
});

it.each([
  { content: "", requestId: "image-only", useDataUrl: true },
  { content: "Describe this image", requestId: "image-and-text", useDataUrl: false },
])("submits $requestId as a message with images through the input endpoint", async ({ content, requestId, useDataUrl }) => {
  const app = await createBoundChatApp();
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
  const metadata = { source: "chat" };
  const response = await request(app).post("/api/sessions/chat").send({
    session_id: "s",
    model_id: "m",
    thinking: "high",
    request_id: requestId,
    content,
    images: [{ media_type: "image/png", data: useDataUrl ? `data:image/png;base64,${data}` : data }],
    metadata,
  });

  expect(state.client.submitSessionInput).toHaveBeenCalledExactlyOnceWith({
    session_id: "bound-s",
    request_id: requestId,
    input: { kind: "message", text: content, images: [{ media_type: "image/png", data }], metadata },
    config: expect.objectContaining({
      agent: expect.objectContaining({ model_policy: expect.objectContaining({ model_id: "m" }) }),
      models: [expect.objectContaining({ id: "m" })],
    }),
  });
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ status: "delivered", request_id: requestId });
});

it("uses the newly saved project primary for an existing session's edited resend and leaves recovery read-only", async () => {
  const { productConfig } = await import("../config");
  productConfig.resourceSourceDeviceId = "local";
  const app = await createBoundChatApp();
  app.use("/api/projects", (await import("./projects")).default);
  state.db.prepare(`INSERT INTO devices(id,device_id,name,type,config,owner_user_id,created_at,updated_at)
    VALUES('d','local','Local','local',?,'local-user','now','now')`).run(JSON.stringify({ root_path: root }));
  const oldRoot = path.join(root, "former-primary");
  const newRoot = path.join(root, "new-primary");
  for (const [workspace, name] of [[oldRoot, "former-primary"], [newRoot, "new-primary"]]) {
    const skillDir = path.join(workspace, ".agents", "skills", `${name}-guide`);
    const agentDir = path.join(workspace, ".agents", "agents");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), `Rule from ${name} only.`);
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), `---\nname: ${name}-guide\ndescription: Guide from ${name}\n---\nGuide.\n`);
    fs.writeFileSync(path.join(agentDir, `${name}-worker.md`), `---\nname: ${name}-worker\ndescription: Worker from ${name}\nskills: [${name}-guide]\n---\nWork.\n`);
  }
  const created = await request(app).post("/api/projects").send({
    title: "Project to reorder", workspaces: [oldRoot, newRoot].map(workspace => ({ device_id: "local", path: workspace })),
  }).expect(200);
  const { id: projectId, workspaces: initialWorkspaces } = created.body;
  const [former, promoted] = initialWorkspaces;
  const snapshot = () => state.db.prepare("SELECT project_id, project_path, active_workspace_id, workspaces FROM sessions WHERE id = 's'").get();
  state.db.prepare("UPDATE sessions SET project_id=?, project_path=?, active_workspace_id=?, workspaces=? WHERE id='s'")
    .run(projectId, oldRoot, former.id, JSON.stringify(initialWorkspaces));
  const before = snapshot();

  await request(app).patch(`/api/projects/${projectId}/workspaces/${promoted.id}`).send({ sort_order: 0 }).expect(200);
  const project = await request(app).get(`/api/projects/${projectId}`).expect(200);
  expect(project.body.workspaces.map((workspace: { id: string }) => workspace.id)).toEqual([promoted.id, former.id]);
  expect(snapshot()).toEqual(before);
  expect(state.openWorkspace).not.toHaveBeenCalled();
  expect(state.client.submitSessionInput).not.toHaveBeenCalled();

  const rewind = await request(app).post("/api/sessions/rollback").send({
    session_id: "s", checkpoint_id: "prior-input", request_id: "rewind-for-edit",
  }).expect(200);
  expect(rewind.body).toEqual({ status: "rewound", session_id: "s", request_id: "rewind-for-edit" });
  expect(state.client.rewindSessionFromCheckpoint).toHaveBeenCalledExactlyOnceWith({
    session_id: "bound-s", checkpoint_id: "prior-input", request_id: "rewind-for-edit",
  });
  expect(snapshot()).toEqual(before);
  expect(state.openWorkspace).not.toHaveBeenCalled();
  expect(state.client.submitSessionInput).not.toHaveBeenCalled();

  state.client.submitSessionInput.mockImplementationOnce(async ({ request_id }) => {
    expect(snapshot()).toEqual(before);
    return { request_id, status: "accepted" };
  });
  const { workspaces } = project.body;
  const editedRequestId = "edited-input-on-new-primary";
  const edited = await request(app).post("/api/sessions/chat").send({
    session_id: "s", model_id: "m", thinking: "high", request_id: editedRequestId, content: "Edited input",
    workspaces, active_workspace_id: workspaces[0].id,
  }).expect(200);
  expect(edited.body).toEqual({ status: "delivered", request_id: editedRequestId });
  expect(state.client.submitSessionInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    session_id: "bound-s", request_id: editedRequestId, input: { kind: "message", text: "Edited input" },
  }));
  const config = sentConfig(0);
  expect(config.workspaces).toEqual({ active: promoted.id, list: [
    { id: promoted.id, root_uri: deviceFileUri("local", newRoot) }, { id: former.id, root_uri: deviceFileUri("local", oldRoot) },
  ] });
  const skill = expect.objectContaining({ name: "new-primary-guide", source_uri: deviceFileUri("local", path.join(newRoot, ".agents/skills/new-primary-guide")) });
  const skillNames = (config.skills as { name: string }[]).map(item => item.name);
  const subagents = config.subagents as { name: string }[];
  expect(config.skills).toContainEqual(skill);
  expect(skillNames).not.toContain("former-primary-guide");
  expect(subagents).toContainEqual(expect.objectContaining({ name: "new-primary-worker", skills: [skill] }));
  expect(subagents.map(item => item.name)).not.toContain("former-primary-worker");
  expect(config.system_prompt).toContain("Rule from new-primary only.");
  expect(config.system_prompt).not.toContain("Rule from former-primary only.");
  expect(snapshot()).toMatchObject({ project_id: projectId, project_path: oldRoot, active_workspace_id: promoted.id });

  const saved = snapshot();
  state.openWorkspace.mockClear();
  await request(app).patch(`/api/projects/${projectId}/workspaces/${former.id}`).send({ sort_order: -1 }).expect(200);
  const recovered = await request(app).post("/api/sessions/chat").send({
    session_id: "s", recover: { request_id: editedRequestId },
  }).expect(200);
  expect(recovered.body).toEqual({ status: "delivered", request_id: editedRequestId, recovered: true });
  expect(state.client.readSessionInput).toHaveBeenCalledExactlyOnceWith("bound-s", editedRequestId);
  expect(state.client.submitSessionInput).toHaveBeenCalledTimes(1);
  expect(state.openWorkspace).not.toHaveBeenCalled();
  expect(snapshot()).toEqual(saved);
});

it("real scans preserve global/project/child skill descriptions and skip invalid skills before SDK dispatch", async () => {
  const { productConfig } = await import("../config"); productConfig.resourceSourceDeviceId = "local";
  const project = path.join(root, "project");
  for (const [dir, name, description] of [[path.join(root, "skills", "global-guide"), "global-guide", "Global convention"], [path.join(project, ".agents", "skills", "project-guide"), "project-guide", "Project convention"], [path.join(project, ".agents", "skills", "invalid"), "invalid", ""], [path.join(root, "skills", "invalid-global"), "invalid-global", ""]]) {
        fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`);
  }
    fs.writeFileSync(path.join(root, "skills/global-guide/SKILL.md"), "---\nname: global-guide\ndescription: >-\n  Global convention\n  keeps folded meaning\n---\nBody.\n");
    fs.writeFileSync(path.join(project, ".agents/skills/project-guide/SKILL.md"), "---\nname: project-guide\ndescription: |\n  Project convention\n  keeps the newline\n---\nBody.\n");
  const invalidType = path.join(project, ".agents/skills/invalid-type"); fs.mkdirSync(invalidType, { recursive: true });
    fs.writeFileSync(path.join(invalidType, "SKILL.md"), "---\nname: invalid-type\ndescription: 42\n---\nBody.\n");
  const agents = path.join(project, ".agents", "agents"); fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, "worker.md"), "---\nname: worker\ndescription: worker\nskills: [global-guide, project-guide, invalid]\ntools: [Skill, Read]\n---\nRun the task.\n");
  state.db.prepare("INSERT INTO agents(id,name,description,is_default,created_at,updated_at) VALUES('agent_default','Main','Main',1,'now','now')").run();
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,project_path,created_at,updated_at) VALUES('s','agent_default','local-user',?,'now','now')").run(project);
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,created_at,updated_at) VALUES('p','local-user','P','openai','fixture','now','now')").run();
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,context_size,created_at,updated_at,definition) VALUES('m','local-user','p','sample',200000,'now','now',?)").run(FIXTURE_TIERS);
  state.db.prepare("INSERT INTO devices(id,device_id,name,type,config,owner_user_id,created_at,updated_at) VALUES('d','local','Local','local',?,'local-user','now','now')").run(JSON.stringify({ root_path: root }));
  const { fixtureEngineServices } = await import("../../test-fixtures/engine-services");
  const { createEngineSessionContextMiddleware } = await import("./engine-session-context");
  const services = fixtureEngineServices(state.db, root);
  const engine = services.store.create({ owner_user_id: "local-user", name: "Fixture engine", kind: "builtin_local",
    endpoint: "http://127.0.0.1:18221", product_id: "fixture", product_auth_version: "1", product_key_version: "1",
    engine_api_version: "1", client_sdk_version: "1", endpoint_policy: "trusted_host_loopback", principal_scope: "user",
    engine_subject: "local-user", transport_key_revision: "1", private_key_pem: "resource-fixture" });
  services.store.bindSession({ owner_user_id: "local-user", product_session_id: "s", connection_id: engine.connection_id,
    product_id: engine.product_id, engine_session_id: "s", main_agent_id: "agent_default", binding_revision: "1" });
  vi.spyOn(services.clients, "get").mockReturnValue(state.client as unknown as ReturnType<typeof services.clients.get>);
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), (await import("./sessions")).default);
  app.use("/api/subagents", (await import("./subagents")).default);
  state.db.prepare("UPDATE agents SET tool_ids=? WHERE id='agent_default'").run('["Read","Skill"]');
    const inherit = await request(app).post("/api/subagents/upsert").send({ name: "inherit-case", description: "tools inherit, skills empty", system_prompt: "Run the task.", tools: [], skills: null });
  expect(inherit.status).toBe(200); expect(inherit.body.definition).not.toHaveProperty("tools"); expect(inherit.body.definition.skills).toEqual([]);
    const explicit = await request(app).post("/api/subagents/upsert").send({ name: "explicit-case", description: "tool whitelist and explicit skills", system_prompt: "Run the task.", tools: ["Read"], skills: ["global-guide"] });
  expect(explicit.status).toBe(200);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const result = await request(app).post("/api/sessions/chat").send({ session_id: "s", model_id: "m", thinking: "high", content: "hi", workspaces: [{ id: "local", device_id: "local", path: project }], active_workspace_id: "local" });
    expect(result.status).toBe(200);
    const config = sentConfig(0) as Record<string, unknown>;
        const skills = [{ name: "global-guide", description: "Global convention keeps folded meaning", source_uri: deviceFileUri("local", path.join(root, "skills", "global-guide")) }, { name: "project-guide", description: "Project convention\nkeeps the newline\n", source_uri: deviceFileUri("local", path.join(project, ".agents", "skills", "project-guide")) }];
    expect(config.skills).toEqual(skills);
    expect(config.tools).toEqual(["Read", "Skill"]);
    const inherited = (config.subagents as Array<Record<string,unknown>>).find((item)=>item.name==="inherit-case")!;
    expect(inherited).not.toHaveProperty("tools"); expect(inherited.skills).toEqual([]);
    expect((config.subagents as Array<Record<string,unknown>>).find((item)=>item.name==="explicit-case")).toMatchObject({ tools:["Read"], skills:[skills[0]] });
    expect((config.subagents as Array<Record<string, unknown>>).find((item) => item.name === "worker")).toMatchObject({ tools: ["Skill", "Read"], skills });
    expect(warn.mock.calls.flat().join(" ")).toMatch(/invalid/);
    state.db.prepare("INSERT INTO devices(id,device_id,name,type,config,base_url,owner_user_id,created_at,updated_at) VALUES('r','remote','Remote','http',?,'https://remote.example','local-user','now','now')").run(JSON.stringify({ root_path: "/remote/runtime-data" }));
    state.db.prepare("UPDATE devices SET headers=? WHERE device_id='remote'").run(JSON.stringify({ Authorization: "Bearer fixture" }));
    const mixed = await request(app).post("/api/sessions/chat").send({ session_id: "s", model_id: "m", thinking: "high", content: "mixed", workspaces: [{ id: "ws-local", device_id: "local", path: project }, { id: "ws-remote", device_id: "remote", path: "/remote/ws" }], active_workspace_id: "ws-local" });
    expect(mixed.status).toBe(200);
    const mixedConfig = sentConfig(1) as Record<string, unknown>;
    expect((mixedConfig.devices as { list: Array<Record<string, unknown>> }).list)
      .toContainEqual(expect.objectContaining({ id: "remote", root: "/remote/runtime-data" }));
    expect(mixedConfig.skills).toEqual(skills);
    expect((mixedConfig.subagents as Array<Record<string, unknown>>).find((item) => item.name === "worker")?.skills).toEqual(skills);
    const selectedRemote = await request(app).post("/api/sessions/chat").send({ session_id: "s", model_id: "m", thinking: "high", content: "remote only", workspaces: [{ id: "remote", device_id: "remote", path: "/remote/ws" }], active_workspace_id: "remote" });
    expect(selectedRemote.status).toBe(200);
    const remoteConfig = sentConfig(2) as Record<string, unknown>;
    expect(remoteConfig.skills).toEqual([skills[0]]);
    // The selected remote workspace is unreachable. Global skills still have their local source,
    // but neither the host's project worker nor an unselected local workspace may be added.
    expect((remoteConfig.subagents as Array<Record<string, unknown>>).some(item => item.name === "worker")).toBe(false);
    expect((remoteConfig.devices as { list: Array<{ id: string }> }).list.map(item => item.id)).toEqual(["remote", "local"]);
    expect(remoteConfig.workspaces).toEqual({ active: "remote", list: [{ id: "remote", root_uri: "file://remote/remote/ws" }] });
    const rejected = await request(app).post("/api/sessions/chat").send({ session_id: "s", model_id: "m", thinking: "high", content: "bad rules", devices: [{ device_id: "local", workspace: project }], current_device_id: "local", permission: { preset: "workspace_default", rules: [{ tool: "Bash", pattern: "rm *", decision: "trusted" }] } });
    expect(rejected.status).toBe(400); expect(rejected.body.code).toBe("INVALID_CONFIG");
    // Ordinary sends travel through the same-generation input entry now; the count is the same.
    expect(state.client.submitSessionInput).toHaveBeenCalledTimes(3);
  } finally { warn.mockRestore(); }
});

it.each(["builtin_local", "manual_remote"] as const)("%s scans an HTTPS workspace once and retains separately sourced global resources", async kind => {
  const project = path.join(root, "https-checkout");
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  write(path.join(root, "skills/host-guide/SKILL.md"), "---\nname: host-guide\ndescription: Host guide\n---\nHost.");
  write(path.join(root, "skills/host-guide/.meta.json"), '{"source":"local","version":"1.4.0"}');
  write(path.join(root, "rules/host.md"), "Global rule from Anywhere.");
  write(path.join(root, ".agents/agents/host-worker.md"), "---\nname: host-worker\ndescription: Host worker\n---\nWork.");
  write(path.join(project, ".agents/skills/repo-guide/SKILL.md"), "---\nname: repo-guide\ndescription: Repo guide\nmetadata:\n  version: '2.0'\n---\nRepo.");
  write(path.join(project, "AGENTS.md"), "Rule from HTTPS workspace.");
  write(path.join(project, ".agents/agents/repo-worker.md"), "---\nname: repo-worker\ndescription: Repo worker\nskills: [host-guide, repo-guide]\n---\nWork.");
  write(path.join(project, ".agents", "mcp.json"), '{"mcpServers":{"repo-only":{"command":"/usr/bin/false"}}}');
  const { upsertMcp } = await import("../services/mcp-service");
  upsertMcp("host-mcp", { transport: "http", url: "https://host.invalid/mcp" });
  state.db.prepare("INSERT INTO agents(id,name,description,is_default,created_at,updated_at) VALUES('agent_default','Main','Main',1,'now','now')").run();
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES('s','agent_default','local-user','now','now')").run();
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,created_at,updated_at) VALUES('p','local-user','p','openai','fixture','now','now')").run();
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,context_size,created_at,updated_at,definition) VALUES('m','local-user','p','sample',200000,'now','now',?)").run(FIXTURE_TIERS);
  state.db.prepare("INSERT INTO devices(id,device_id,name,type,config,base_url,headers,owner_user_id,created_at,updated_at) VALUES('https-row','https-ref','HTTPS fixture','http',?, 'https://fixture.invalid', ?, 'local-user','now','now')")
    .run(JSON.stringify({ root_path: "/remote/runtime-data" }), JSON.stringify({ Authorization: "Bearer fixture" }));
  const { fixtureEngineServices } = await import("../../test-fixtures/engine-services");
  const { createEngineSessionContextMiddleware } = await import("./engine-session-context");
  const lookupSelected = vi.fn(async () => ({ deviceId: "physical-local", endpoint: "de_local_fixture", credential: "fixture-local" }));
  const services = { ...fixtureEngineServices(state.db, root), reverseDevices: { lookupSelected } };
  const remote = kind === "manual_remote";
  const engine = services.store.create({ owner_user_id: "local-user", name: "Fixture engine", kind,
    endpoint: remote ? "https://engine.invalid" : "http://127.0.0.1:18221", product_id: "fixture", product_auth_version: "1", product_key_version: "1",
    engine_api_version: "1", client_sdk_version: "1", endpoint_policy: remote ? "verified_https" : "trusted_host_loopback", principal_scope: "user",
    engine_subject: "local-user", transport_key_revision: "1", private_key_pem: "resource-fixture" }, undefined, true);
  services.store.bindSession({ owner_user_id: "local-user", product_session_id: "s", connection_id: engine.connection_id,
    product_id: engine.product_id, engine_session_id: "s", main_agent_id: "agent_default", binding_revision: "1" });
  vi.spyOn(services.clients, "get").mockReturnValue(state.client as unknown as ReturnType<typeof services.clients.get>);
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), (await import("./sessions")).default);
  const send = () => request(app).post("/api/sessions/chat").send({
    session_id: "s", model_id: "m", thinking: "high", content: "fixture",
    workspaces: [{ id: "ws-remote", device_id: "https-ref", path: project }], active_workspace_id: "ws-remote",
  });
  const response = await send();
  // Same-generation `accepted` is reported through the product's `delivered` receipt, now carrying request_id.
  expect(response.body).toMatchObject({ status: "delivered" });
  expect(typeof (response.body as { request_id?: unknown }).request_id).toBe("string");
  expect(state.openWorkspace).toHaveBeenCalledExactlyOnceWith("https-ref", "local-user", project);
  const config = sentConfig(0);
  const host = { name: "host-guide", description: "Host guide", source_uri: deviceFileUri("local", path.join(root, "skills/host-guide")) };
  const repo = { name: "repo-guide", description: "Repo guide", source_uri: deviceFileUri("https-ref", path.join(project, ".agents/skills/repo-guide")) };
  expect(config).toMatchObject({
    devices: { list: [
      { id: "https-ref", type: "http", base_url: "https://fixture.invalid" },
      remote ? { id: "local", type: "ws", endpoint: "de_local_fixture", token: { $enc: "fixture(fixture-local)" } } : { id: "local", type: "local" },
    ] },
    workspaces: { active: "ws-remote", list: [{ id: "ws-remote", root_uri: deviceFileUri("https-ref", project) }] },
    skills: [host, repo],
    subagents: expect.arrayContaining([expect.objectContaining({ name: "host-worker", skills: [host, repo] }), expect.objectContaining({ name: "repo-worker", skills: [host, repo] })]),
    mcps: expect.arrayContaining([expect.objectContaining({ name: "host-mcp" })]),
  });
  // The product does not manage release versions for local or repository skills.
  // Neither a local display label nor repository frontmatter generates a wire version.
  expect(config).toHaveProperty("skills", [host, repo]);
  expect(config).toHaveProperty("system_prompt", expect.stringContaining("Global rule from Anywhere."));
  expect(config).toHaveProperty("system_prompt", expect.stringContaining("Rule from HTTPS workspace."));
  expect(config).not.toHaveProperty("mcps", expect.arrayContaining([expect.objectContaining({ name: "repo-only" })]));
  expect(lookupSelected).toHaveBeenCalledTimes(remote ? 1 : 0);
  if (remote) {
    services.store.setLocalDeviceAllowed("local-user", engine.connection_id, engine.connection_revision, false);
    await send().expect(200);
    expect(lookupSelected).toHaveBeenCalledTimes(1);
    expect(sentConfig(1)).toMatchObject({
      devices: { list: [{ id: "https-ref", type: "http" }] },
      skills: [repo],
      subagents: expect.arrayContaining([expect.objectContaining({ name: "host-worker", skills: [repo] }), expect.objectContaining({ name: "repo-worker", skills: [repo] })]),
    });
  }
});

it("creation and later sends rebuild inherited child catalogs and restart-sensitive MCP endpoints without changing explicit selections", async () => {
  const { productConfig } = await import("../config"); productConfig.resourceSourceDeviceId = "local";
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  const { ensureBuiltinSubagentsMaterialized } = await import("../services/subagents-service");
  ensureBuiltinSubagentsMaterialized();
  const agents = path.join(project, ".agents", "agents"); fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, "inherit.md"), "---\nname: inherit\ndescription: Inherited skills\n---\nRun the task.\n");
  fs.writeFileSync(path.join(agents, "disabled.md"), "---\nname: disabled\ndescription: No skills\nskills: []\n---\nRun the task.\n");
  fs.writeFileSync(path.join(agents, "subset.md"), "---\nname: subset\ndescription: Selected skill\nskills: [guide]\n---\nRun the task.\n");
  const writeSkill = (name: string, description: string) => {
    const dir = path.join(project, ".agents", "skills", name); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nInstructions.\n`);
  };
  writeSkill("guide", "First guide");
  fs.writeFileSync(path.join(project, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { project: { url: "https://first.example/mcp" } } }));
  vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:19001");
  vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "first-fixture-token");
  state.db.prepare("INSERT INTO agents(id,name,description,is_default,created_at,updated_at) VALUES('agent_default','Main','Main',1,'now','now')").run();
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,created_at,updated_at) VALUES('p','local-user','P','openai','fixture','now','now')").run();
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,context_size,created_at,updated_at,definition) VALUES('m','local-user','p','first-model',200000,'now','now',?)").run(FIXTURE_TIERS);
  state.db.prepare("INSERT INTO devices(id,device_id,name,type,config,owner_user_id,created_at,updated_at) VALUES('d','local','Local','local',?,'local-user','now','now')").run(JSON.stringify({ root_path: root }));
  const { EngineConnectionStore } = await import("../db/engine-connections");
  const { EngineCredentialVault } = await import("../services/engine/credential-vault");
  const { EngineContextResolver } = await import("../services/engine/context");
  const { createEngineSessionContextMiddleware } = await import("./engine-session-context");
  const store = new EngineConnectionStore(state.db, new EngineCredentialVault(state.db, root));
  const engine = store.create({ owner_user_id: "local-user", name: "Local test engine", kind: "builtin_local",
    endpoint: "http://127.0.0.1:18221", product_id: "fixture", product_auth_version: "1", product_key_version: "1",
    engine_api_version: "1", client_sdk_version: "1", endpoint_policy: "trusted_host_loopback", principal_scope: "user",
    engine_subject: "local-user", transport_key_revision: "1", private_key_pem: "resource-fixture" });
  const resolver = new EngineContextResolver(store);
  const clients = { get: () => state.client, assert: resolver.assertCurrent.bind(resolver) };
  const services = { store, resolver, clients } as unknown as ReturnType<typeof import("../services/engine/backend-context").engineBackendServices>;
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), (await import("./sessions")).default);
  const created = await request(app).post("/api/sessions/create").send({ connection_id: engine.connection_id,
    window_id: "resource-test", selection_revision: "1", request_id: "resource-project-create",
    model_id: "m", project_path: project, workspaces: [{ id: "local", device_id: "local", path: project }], active_workspace_id: "local" });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  expect(created.body).toMatchObject({ project_id: expect.any(String), project_path: project.split(path.sep).join("/"), connection_id: engine.connection_id });
  // Ordinary creation now travels through the same-generation create; creation still carries no config (CF-01).
  expect(state.client.createSessionNext.mock.calls[0][0]).not.toHaveProperty("config");
  const send = (requestId: string) => request(app).post("/api/sessions/chat").send({ session_id: created.body.id, model_id: "m", thinking: "high", content: "continue", request_id: requestId });
  expect((await send("first-message")).status).toBe(200);
  // Same-generation request read through the legacy lens (agent section lifted); `model` is now models[0].
  const configAt = (index: number): { skills: unknown[]; subagents: Array<{ name: string; skills: unknown[]; model?: unknown }>; mcps: Array<{ name: string; url: string; headers?: { Authorization: { $enc: string } } }>; model: { name: string } } => {
    const c = sentConfig(index);
    return { ...c, model: (c.models as Array<Record<string, unknown>>)[0] } as unknown as ReturnType<typeof configAt>;
  };
  const first = configAt(0);
  expect(first.subagents.map(item => item.name).sort()).toEqual(["disabled", "inherit", "subset", "worker"]);
  const worker = first.subagents.find(item => item.name === "worker");
  expect(worker?.skills).toEqual(first.skills);
  expect(worker).not.toHaveProperty("permission");
  expect(first.subagents.find(item => item.name === "inherit")?.skills).toEqual(first.skills);
  expect(first.subagents.find(item => item.name === "disabled")?.skills).toEqual([]);
  expect(first.subagents.find(item => item.name === "subset")?.skills).toEqual(first.skills);
  const firstBrowser = first.mcps.find(item => item.name === "anywhere-browser")!;
  expect(firstBrowser.url).toBe("http://127.0.0.1:19001/mcp");

  // A desktop restart changes the bridge address; the product-issued credential for the same
  // account and binding does not change, so a Run that resumes after the restart is still accepted.
  // Disk resources and the selected main model may also change while this session survives.
  vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:19002");
  vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "second-fixture-token");
  writeSkill("guide", "Updated guide"); writeSkill("new-guide", "New guide");
  fs.writeFileSync(path.join(project, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { replacement: { url: "https://second.example/mcp" } } }));
  state.db.prepare("UPDATE models SET model='second-model' WHERE id='m'").run();
  // Repository changes are discovered on the next send without an enable operation.
  expect((await send("follow-up")).status).toBe(200);
  const second = configAt(1);
  expect(second.model.name).toBe("second-model");
  expect(second.skills).toEqual(expect.arrayContaining([expect.objectContaining({ name: "guide", description: "Updated guide" }), expect.objectContaining({ name: "new-guide", description: "New guide" })]));
  expect(second.subagents.find(item => item.name === "worker")?.skills).toEqual(second.skills);
  expect(second.subagents.find(item => item.name === "inherit")?.skills).toEqual(second.skills);
  expect(second.subagents.find(item => item.name === "worker")).not.toHaveProperty("model");
  expect(second.subagents.find(item => item.name === "disabled")?.skills).toEqual([]);
  expect(second.subagents.find(item => item.name === "subset")?.skills).toEqual([expect.objectContaining({ name: "guide", description: "Updated guide" })]);
  expect(second.mcps.some(item => item.name === "project")).toBe(false);
  expect(second.mcps).toContainEqual(expect.objectContaining({ name: "replacement", url: "https://second.example/mcp" }));
  const secondBrowser = second.mcps.find(item => item.name === "anywhere-browser")!;
  expect(secondBrowser.url).toBe("http://127.0.0.1:19002/mcp");
  expect(secondBrowser.headers?.Authorization).toEqual(firstBrowser.headers?.Authorization);

  // Retrying a receipt must still assemble today's resource catalog; an explicit
  // subset whose only skill disappeared must become [] rather than inherit all.
  fs.rmSync(path.join(project, ".agents", "skills", "guide"), { recursive: true });
  expect((await send("follow-up")).status).toBe(200);
  const retry = configAt(2);
  expect(retry.skills).toEqual([expect.objectContaining({ name: "new-guide" })]);
  expect(retry.subagents.find(item => item.name === "worker")?.skills).toEqual(retry.skills);
  expect(retry.subagents.find(item => item.name === "inherit")?.skills).toEqual(retry.skills);
  expect(retry.subagents.find(item => item.name === "subset")?.skills).toEqual([]);
  expect(retry.subagents.find(item => item.name === "disabled")?.skills).toEqual([]);
});
