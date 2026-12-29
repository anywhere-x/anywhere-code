import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, root: "" }));
vi.mock("../db", () => ({ getDb: () => state.db }));

beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-subagent-editor-"));
  vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", state.root);
  vi.resetModules();
  vi.doMock("./resource-paths", async () => ({
    ...await vi.importActual<typeof import("./resource-paths")>("./resource-paths"),
    globalHome: () => state.root,
    subagentsDir: () => path.join(state.root, "subagents"),
    builtinSubagentsDir: () => path.join(state.root, "builtin-subagents"),
  }));
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  const now = new Date().toISOString();
  state.db.prepare("INSERT INTO providers (id,name,provider_type,api_key,enabled,created_at,updated_at) VALUES ('p','P','openai','test-key',1,?,?)").run(now, now);
  state.db.prepare("INSERT INTO models (id,provider_id,provider,model,context_size,created_at,updated_at) VALUES ('m','p','openai','test-model',64000,?,?)").run(now, now);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("./resource-paths");
  vi.unstubAllEnvs();
  vi.resetModules();
  state.db.close();
  fs.rmSync(state.root, { recursive: true, force: true });
});

it("subagent avatars are retired: no avatar route, no stored avatar, none on the list or in engine definitions", async () => {
  // 升级前用户可以给子代理手选头像：POST /subagents/avatar 写入产品 settings 的 subagent_avatar:<key>，
  // 列表接口按用户下发 avatar。现在头像一律由前端按名称哈希生成，后端不再接收、保存或下发它。
  const { upsertSubagent, listSubagentsForUi, buildGlobalSubagents } = await import("./subagents-service");
  const express = (await import("express")).default;
  const request = (await import("supertest")).default;
  const router = (await import("../routes/subagents")).default;
  const app = express(); app.use(express.json()); app.use("/api/subagents", router);
  upsertSubagent({ name: "reader", description: "Reading", system_prompt: "Read" }, "alice");
  const listed = listSubagentsForUi("alice").find(item => item.name === "reader")!;
  expect(listed).not.toHaveProperty("avatar");
  for (const payload of buildGlobalSubagents(undefined, "alice")) expect(payload).not.toHaveProperty("avatar");
  expect(fs.readFileSync(path.join(state.root, "subagents/reader.md"), "utf8")).not.toContain("avatar:");
  const res = await request(app).post("/api/subagents/avatar").set("X-User-Id", "alice").send({ key: "product/reader", avatar: { shape: "star", color: "pink" } });
  expect(res.status).toBe(404);
  expect(state.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'subagent_avatar:%'").get()).toEqual({ n: 0 });
});

it("an avatar on the upsert payload is ignored and the rest of the definition is still saved", async () => {
  // 旧前端或旧调用方仍可能在载荷里带 avatar。它既不报错也不落库，其余字段照常保存。
  const { upsertSubagent, listSubagentsForUi } = await import("./subagents-service");
  const saved = upsertSubagent({ name: "legacy-reader", description: "Reading", system_prompt: "Read", avatar: { shape: "flower", color: "teal" } }, "alice");
  expect(saved).not.toHaveProperty("avatar");
  expect(saved).toMatchObject({ name: "legacy-reader", description: "Reading" });
  expect(state.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'subagent_avatar:%'").get()).toEqual({ n: 0 });
  expect(listSubagentsForUi("alice").find(item => item.name === "legacy-reader")).not.toHaveProperty("avatar");
});

it("rolls the model selection back and keeps the old file when installing the definition fails", async () => {
  const { upsertSubagent } = await import("./subagents-service");
  const { readSubagentModelPreferences } = await import("./subagent-models");
  const base = { name: "reader", description: "Reading", system_prompt: "Read documents", model_selection: null };
  upsertSubagent(base, "local-user");
  const target = path.join(state.root, "subagents/reader.md");
  const previous = fs.readFileSync(target, "utf8");
  const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("disk write failed"); });
  expect(() => upsertSubagent({ ...base, description: "must not be saved", model_selection: { model_id: "m", thinking: "off" } }, "local-user")).toThrow("disk write failed");
  rename.mockRestore();
  expect(fs.readFileSync(target, "utf8")).toBe(previous);
  expect(readSubagentModelPreferences("local-user").get("product/reader")).toBeUndefined();
  expect(fs.readdirSync(path.dirname(target))).toEqual(["reader.md"]);
});

it("UI service and real route responses redact nested model secrets while internal execution retains them", async () => {
  const { upsertSubagent, listSubagentsForUi, listSubagents } = await import("./subagents-service");
  const express = (await import("express")).default;
  const request = (await import("supertest")).default;
  const router = (await import("../routes/subagents")).default;
  const app = express(); app.use(express.json()); app.use("/api/subagents", router);
  const base = { name: "private-reader", description: "Reading", system_prompt: "Read documents" };
  const model = { id: "product-child-model", provider: "openai", model: "private-model", api_key: "secret-inline-fixture", parameters: { token: "secret-param-fixture" }, extra_body: { auth: { api_key: "secret-nested-fixture" } } };
  const created = upsertSubagent({ ...base, model_config: model }, "alice");
  for (const value of [created, listSubagentsForUi("bob"), listSubagentsForUi()]) {
    expect(JSON.stringify(value)).not.toContain("secret-");
  }
  const read = await request(app).get("/api/subagents").set("X-User-Id", "bob");
  expect(read.status).toBe(200); expect(JSON.stringify(read.body)).not.toContain("secret-");
  expect(read.body.items.find((item: { name: string }) => item.name === base.name)).toMatchObject({ model_source: "definition", definition: { model_config: { id: "product-child-model", provider: "openai", model: "private-model" } } });
  const saved = await request(app).post("/api/subagents/upsert").set("X-User-Id", "alice").send({ ...base, description: "New description", model_config: created.definition.model_config });
  expect(saved.status).toBe(200); expect(JSON.stringify(saved.body)).not.toContain("secret-");
  expect(listSubagents().find((item) => item.name === base.name)?.definition.model_config).toEqual(model);
  const changed = await request(app).post("/api/subagents/upsert").set("X-User-Id", "alice").send({ ...base, model_config: { provider: "anthropic", model: "other-model" } });
  expect(changed.status).toBe(400);
  expect(listSubagents().find((item) => item.name === base.name)?.definition.model_config).toEqual(model);
});

it("account model selection takes precedence over the file, including explicit inheritance", async () => {
  const { buildGlobalSubagents, listSubagentsForUi } = await import("./subagents-service");
  const writeLegacy = state.db.prepare("INSERT OR REPLACE INTO settings(owner_user_id,key,value,updated_at) VALUES ('local-user','subagent_model:product/reader',?,'legacy')");
  const directory = path.join(state.root, "subagents");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "reader.md"), "---\nname: reader\ndescription: Read documents\nmodel: model-from-file\nthinking_level: high\n---\nRead.\n");
  const payload = () => buildGlobalSubagents(undefined, "local-user").find(item => item.name === "reader");
  const shown = () => listSubagentsForUi("local-user").find(item => item.name === "reader");
  expect(payload()).toMatchObject({ model: "model-from-file", thinking_level: "high" });
  expect(shown()).toMatchObject({ model_source: "definition" });
  writeLegacy.run(JSON.stringify({ model_id: "m", thinking: "off" }));
  // Legacy settings no longer override the Markdown definition.
  expect(payload()).toMatchObject({ model: "model-from-file", thinking_level: "high" });
  expect(payload()).not.toHaveProperty("model_config");
  writeLegacy.run("null");
  expect(payload()).toMatchObject({ model: "model-from-file", thinking_level: "high" });
  expect(shown()).toMatchObject({ model_source: "definition" });
});

it("reads legacy model settings without rewriting them and persists distinct account modes through the model route", async () => {
  const { buildGlobalSubagents, upsertSubagent } = await import("./subagents-service");
  const route = (await import("../routes/subagents")).default;
  const express = (await import("express")).default;
  const request = (await import("supertest")).default;
  const app = express(); app.use(express.json()); app.use("/api/subagents", route);
  const base = { description: "Reading", system_prompt: "Read documents" };
  for (const name of ["default", "old-fixed", "old-null"]) upsertSubagent({ ...base, name });
  upsertSubagent({ ...base, name: "file-fixed", model_config: { id: "file-model", model: "file-wire", api_key: "fixture-key" } });
  const model = { model_id: "m", thinking: "off" };
  const putLegacy = state.db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES ('local-user',?,?,'legacy')");
  putLegacy.run("subagent_model:product/old-fixed", JSON.stringify(model));
  putLegacy.run("subagent_model:product/old-null", "null");
  const persisted = () => state.db.prepare("SELECT key,value,updated_at FROM settings ORDER BY key").all();
  const legacy = persisted();
  const read = async (owner: string) => Object.fromEntries((await request(app).get("/api/subagents").set("X-User-Id", owner)
    .expect(200)).body.items.map((item: { name: string }) => [item.name, item]));
  expect(await read("local-user")).toMatchObject({
    default: { model_mode: "automatic", model_selection: null },
    "old-fixed": { model_mode: "fixed", model_selection: model, model_source: "selection" },
    "old-null": { model_mode: "inheritFixed", model_selection: null, model_source: "inherit" },
    "file-fixed": { model_mode: "fixed", model_selection: null, model_source: "definition" },
  });
  expect(persisted()).toEqual(legacy);

  const key = "product/file-fixed";
  const save = (body: object) => request(app).post("/api/subagents/model").set("X-User-Id", "local-user").send({ key, ...body });
  for (const [mode, selection] of [["fixed", model], ["inheritFixed", null], ["automatic", undefined]] as const) {
    const response = await save({ mode, selection }).expect(200);
    expect(response.body).toMatchObject({ key, mode, selection: null });
    expect((await read("local-user"))["file-fixed"]).toMatchObject({ model_mode: mode, model_selection: null, model_source: mode === "fixed" ? "definition" : "inherit" });
    const payload = buildGlobalSubagents(undefined, "local-user").find((item) => item.name === "file-fixed");
    expect(payload).toMatchObject({ model_selection: mode });
  }
  const saved = persisted();
  for (const body of [{ mode: "unknown" }, { mode: "automatic", selection: model }, { mode: "fixed", selection: null }, {}]) {
    await save(body).expect(400);
  }
  expect(persisted()).toEqual(saved);
  expect((await read("other-user"))["file-fixed"]).toMatchObject({ model_mode: "automatic", model_source: "inherit" });
});

it("upsert atomically saves a mode override and can restore the Markdown fixed model", async () => {
  const { upsertSubagent, listSubagentsForUi } = await import("./subagents-service");
  const route = (await import("../routes/subagents")).default;
  const express = (await import("express")).default;
  const request = (await import("supertest")).default;
  const app = express(); app.use(express.json()); app.use("/api/subagents", route);
  const base = { name: "file-fixed", description: "Reading", system_prompt: "Read documents" };
  upsertSubagent({ ...base, model_config: { id: "file-model", model: "file-wire", api_key: "fixture-key" } });
  const save = (body: object) => request(app).post("/api/subagents/upsert").set("X-User-Id", "local-user").send({ ...base, ...body });
  expect((await save({ model_mode: "automatic", model_selection: null }).expect(200)).body).toMatchObject({ model_mode: "automatic" });
  const target = path.join(state.root, "subagents/file-fixed.md");
  const previous = fs.readFileSync(target, "utf8");
  const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("disk write failed"); });
  await save({ model_mode: "fixed", model_selection: { model_id: "m", thinking: "off" }, description: "must not be saved" }).expect(500);
  rename.mockRestore();
  expect(fs.readFileSync(target, "utf8")).toBe(previous);
  expect(listSubagentsForUi("local-user").find((item) => item.name === base.name)).toMatchObject({ model_mode: "automatic" });
  expect((await save({ model_mode: "fixed", model_selection: { model_id: "m", thinking: "off" } }).expect(200)).body).toMatchObject({ model_mode: "fixed", model_source: "definition", model_selection: null });
  expect((await save({ model_mode: "fixed", model_selection: { model_id: "m", thinking: "off" } }).expect(200)).body)
    .toMatchObject({ model_mode: "fixed", model_source: "definition", model_selection: null });
  await save({ name: "no-model", model_mode: "fixed" }).expect(400);
  expect(fs.existsSync(path.join(state.root, "subagents/no-model.md"))).toBe(false);
});

it("writes MCP and model choices into the custom Markdown and emits them from the same definition", async () => {
  const { upsertSubagent, buildGlobalSubagents } = await import("./subagents-service");
  upsertSubagent({ name: "markdown-configured", description: "Configured in Markdown", system_prompt: "Use the declared resources", mcps: ["aop-dev-api"], model_mode: "fixed", model_selection: { model_id: "m", thinking: "off" } }, "local-user");
  const file = fs.readFileSync(path.join(state.root, "subagents/markdown-configured.md"), "utf8");
  // The file records the pick as `型号:档位` — the model's name and tier, never the catalogue id — in one field.
  expect(file).toContain("mcps:"); expect(file).toContain("aop-dev-api"); expect(file).toContain("model: test-model:off");
  expect(file).not.toContain("thinking_level"); expect(file).not.toMatch(/model: m\b/);
  expect(state.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE owner_user_id=? AND (key LIKE 'subagent_model:%' OR key LIKE 'subagent_mcps:%')").get("local-user")).toEqual({ n: 0 });
  const emitted = buildGlobalSubagents(undefined, "local-user").find((item) => item.name === "markdown-configured");
  expect(emitted).toMatchObject({ mcps: ["aop-dev-api"], model: "test-model:off" });
  expect(emitted).not.toHaveProperty("thinking_level");
});

it.each([
  { presence: "unattended" }, { attitude: "proceed" },
  { rules: [{ tools: "Write", decision: "allow" }] },
])("real upsert route rejects unsupported child permission %j without replacing the definition", async (permission) => {
  const { upsertSubagent } = await import("./subagents-service");
  const express = (await import("express")).default;
  const request = (await import("supertest")).default;
  const router = (await import("../routes/subagents")).default;
  const app = express(); app.use(express.json()); app.use("/api/subagents", router);
  const base = { name: "restricted", description: "Reading", system_prompt: "Read documents", permission: { paths: { write: { allow: ["/safe"], deny: ["/private"] }, read: { deny: ["/private"] } }, description: "Safe directory restriction" } };
  upsertSubagent(base);
  const target = path.join(state.root, "subagents/restricted.md"); const previous = fs.readFileSync(target, "utf8");
  const rejected = await request(app).post("/api/subagents/upsert").send({ ...base, permission });
      expect(rejected.status).toBe(400); expect(rejected.body.error).toMatch(/Unsupported field|cannot widen/);
  expect(fs.readFileSync(target, "utf8")).toBe(previous);
});

it("invalid stored permission stays diagnosable in UI and blocks execution or edits until explicitly repaired", async () => {
  const { listSubagentsForUi, buildGlobalSubagents, upsertSubagent } = await import("./subagents-service");
  fs.mkdirSync(path.join(state.root, "subagents"), { recursive: true });
  const target = path.join(state.root, "subagents/invalid.md");
    // preset is already legal (the engine expands it into a fragment); the genuinely illegal shape is expressed with presence
  fs.writeFileSync(target, "---\nname: invalid\ndescription: old permission\npermission:\n  presence: unattended\n---\nRun the task.\n");
  const before = fs.readFileSync(target, "utf8");
  const item = listSubagentsForUi("alice").find((item) => item.name === "invalid")!;
  expect(item.diagnostics).toContainEqual(expect.objectContaining({ field: "permission", code: "invalid_field" }));
  expect(item.definition).not.toHaveProperty("permission");
    expect(() => buildGlobalSubagents(undefined, "alice")).toThrow(/Unsupported field presence/);
  const base = { name: "invalid", description: "Updated description", system_prompt: "Run the task." };
    expect(() => upsertSubagent(base, "alice")).toThrow(/Unsupported field presence/);
  expect(fs.readFileSync(target, "utf8")).toBe(before);
  expect(upsertSubagent({ ...base, permission: null }, "alice").permission_policy).toBe("inherit");
  expect(buildGlobalSubagents(undefined, "alice").find((item) => item.name === "invalid")).not.toHaveProperty("permission");
});


it("current child preset sugar is retained with an explicit description and parent approval inheritance", async () => {
  const { upsertSubagent, buildGlobalSubagents } = await import("./subagents-service");
  const permission = { preset: "readonly", description: "Read-only paths; approval follows the parent" };
  const item = upsertSubagent({ name: "current-preset", description: "Read documents", system_prompt: "Read documents.", permission }, "alice");
  expect(item.definition.permission).toEqual(permission);
  expect(buildGlobalSubagents(undefined, "alice").find((item) => item.name === "current-preset")?.permission).toEqual(permission);
});

it("real subagent upsert uses separate tools inheritance and empty-skills semantics", async () => {
 const express=(await import("express")).default;const request=(await import("supertest")).default;const router=(await import("../routes/subagents")).default;
 const app=express();app.use(express.json());app.use("/api/subagents",router);
 const {listSubagents}=await import("./subagents-service");
  const base={name:"semantics",description:"actual semantics",system_prompt:"Run the task."};
 const created=await request(app).post("/api/subagents/upsert").send({...base,tools:[],skills:[]});
 expect(created.status).toBe(200);expect(created.body.definition).not.toHaveProperty("tools");expect(created.body.definition.skills).toEqual([]);
 expect(listSubagents().find((item)=>item.name===base.name)?.definition).toMatchObject({skills:[]});
 const selected=await request(app).post("/api/subagents/upsert").send({...base,tools:["Read"],skills:["sample"]});
 expect(selected.status).toBe(200);expect(selected.body.definition).toMatchObject({tools:["Read"],skills:["sample"]});
 const inherited=await request(app).post("/api/subagents/upsert").send({...base,tools:[]});
 expect(inherited.status).toBe(200);expect(inherited.body.definition).not.toHaveProperty("skills");
 expect(listSubagents().find((item)=>item.name===base.name)?.definition).not.toHaveProperty("skills");
});

it.each(["reply_token_budget","model_call_timeout_seconds"])("retired child budget %s is diagnosed and preserves the original until explicit current repair",async(field)=>{
 const {upsertSubagent,listSubagentsForUi,buildGlobalSubagents}=await import("./subagents-service");
 fs.mkdirSync(path.join(state.root,"subagents"),{recursive:true});const target=path.join(state.root,"subagents/old-budget.md");
  const original=`---\nname: old-budget\ndescription: old budget\nlimit_config:\n  max_iters: 12\n  ${field}: 100\n---\nRun the task.\n`;fs.writeFileSync(target,original);
 const item=listSubagentsForUi().find((item)=>item.name==="old-budget")!;
 expect(item.diagnostics).toContainEqual(expect.objectContaining({field:"limit_config",message:expect.stringContaining(field)}));
 expect(()=>buildGlobalSubagents()).toThrow(/limit_config/);
  const base={name:"old-budget",description:"Edit",system_prompt:"Run the task."};expect(()=>upsertSubagent(base)).toThrow(/limit_config/);expect(fs.readFileSync(target,"utf8")).toBe(original);
 expect(()=>upsertSubagent({...base,limit_config:{[field]:100}})).toThrow(/limit_config/);
 const write=fs.writeFileSync;
 const failure=vi.spyOn(fs,"writeFileSync").mockImplementation((file,data,options)=>{if(String(file).includes(".history")){write(file,"partial",options);throw new Error("fixture history failure");}return write(file,data,options);});
 expect(()=>upsertSubagent({...base,limit_config:{max_iters:20,max_wall_s:600}})).toThrow("fixture history failure");failure.mockRestore();expect(fs.readFileSync(target,"utf8")).toBe(original);
 expect(fs.readdirSync(path.join(state.root,"subagents/.history"))).toEqual([]);
 const updated=upsertSubagent({...base,limit_config:{max_iters:20,max_wall_s:600}});expect(updated.definition.limit_config).toEqual({max_iters:20,max_wall_s:600});
 const history=path.join(state.root,"subagents/.history");const files=fs.readdirSync(history);expect(files).toHaveLength(1);expect(fs.readFileSync(path.join(history,files[0]),"utf8")).toBe(original);
});


it("PM-25/28 real save/read/edit preserves pure child preset and opaque name", async () => {
  const express = (await import("express")).default;
  const request = (await import("supertest")).default;
  const router = (await import("../routes/subagents")).default;
  const { buildGlobalSubagents } = await import("./subagents-service");
  const app = express(); app.use(express.json()); app.use("/api/subagents", router);
  for (const permission of [{ preset: "readonly" }, { preset: "readonly", name: "Product reading mode" }, { name: "Custom narrowing" }]) {
      const body = { name: "named-reader", description: "Reading", system_prompt: "Read documents.", permission };
    const saved = await request(app).post("/api/subagents/upsert").set("X-User-Id", "alice").send(body);
    expect(saved.status).toBe(200);
    expect(saved.body.definition.permission).toEqual(permission);
    const read = await request(app).get("/api/subagents").set("X-User-Id", "alice");
    const item = read.body.items.find((item: { name: string }) => item.name === body.name);
    expect(item.definition.permission).toEqual(permission);
    const edited = await request(app).post("/api/subagents/upsert").set("X-User-Id", "alice").send({ ...body, permission: item.definition.permission });
    expect(edited.status).toBe(200);
    expect(buildGlobalSubagents(undefined, "alice").find((item) => item.name === body.name)?.permission).toEqual(permission);
  }
});
