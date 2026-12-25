import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "./db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("./db", () => ({ getDb: () => state.db }));
let directory: string;
let config: string;
beforeEach(() => {
 directory=fs.mkdtempSync(path.join(os.tmpdir(),"anywhere-deployment-config-"));config=path.join(directory,"product.yaml");
 fs.writeFileSync(config,"{}");
 vi.stubEnv("ANYWHERE_PRODUCT_CONFIG",config);vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT",path.join(directory,"data"));
 for(const key of ["ANYWHERE_ENGINE_URL","ANYWHERE_ENGINE_URLS","ANYWHERE_LOCAL_DATA_ROOT"]) vi.stubEnv(key,undefined);
 state.db=new Database(":memory:");state.db.exec(SCHEMA_SQL);vi.resetModules();
});
afterEach(()=>{vi.restoreAllMocks();state.db.close();vi.unstubAllEnvs();vi.resetModules();fs.rmSync(directory,{recursive:true,force:true});});
it("loads engine infrastructure from product YAML and expands connection environment variables", async () => {
 vi.stubEnv("ANYWHERE_TEST_PG_DSN", "postgresql://fixture@127.0.0.1/dev");
 fs.writeFileSync(config, "engine:\n  components:\n    store:\n      type: postgres\n      config:\n        dsn: ${ANYWHERE_TEST_PG_DSN}\n    message_bus:\n      type: redis\n      config: {host: 127.0.0.1, port: 6379, db: 1}\n");
 const {productConfig}=await import("./config");
 expect(productConfig.engineComponents).toEqual({
  store:{type:"postgres",config:{dsn:"postgresql://fixture@127.0.0.1/dev"}},
  message_bus:{type:"redis",config:{host:"127.0.0.1",port:6379,db:1}},
 });
});

it("loads explicit Anywhere settings and resolves environment variables in YAML", async () => {
  const root = path.join(directory, "anywhere-data");
  vi.stubEnv("ANYWHERE_PRODUCT_CONFIG", config);
  vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", root);
  vi.stubEnv("ANYWHERE_ENGINE_URL", "https://new-engine.example:8787");
  vi.stubEnv("ANYWHERE_AUTH_USER_INFO_URL", "https://auth.example/user");
  vi.stubEnv("ANYWHERE_DEV_REDIS_PASSWORD", "fixture-value");
  fs.writeFileSync(config, "engine:\n  components:\n    message_bus:\n      config: {password: '${ANYWHERE_DEV_REDIS_PASSWORD}'}\n");
  const { productConfig } = await import("./config");
  expect(productConfig.dataRoot).toBe(root);
  expect(productConfig.engineUrl).toBe("https://new-engine.example:8787");
  expect(productConfig.auth).toMatchObject({ authEnabled: true, userInfoUrl: "https://auth.example/user" });
  expect(productConfig.engineComponents).toEqual({ message_bus: { config: { password: "fixture-value" } } });
});

const validLocal="devices:\n  instances:\n    - device_id: configured\n      name: Local\n      type: local\n      config:\n        root_path: ./files\n";
it.each(["development", "production"])("defaults %s backend to the development profile under an isolated home", async (mode) => {
 const home=path.join(directory,"home");fs.mkdirSync(home);
 vi.spyOn(os,"homedir").mockReturnValue(home);
 vi.stubEnv("HOME",home);vi.stubEnv("USERPROFILE",home);vi.stubEnv("ANYWHERE_GLOBAL_HOME",undefined);vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT",undefined);vi.stubEnv("NODE_ENV",mode);
 const root=path.join(home,".anywhere-code-dev");
 const {productConfig,globalHome}=await import("./config");
 expect(productConfig.dataRoot).toBe(root);
 expect(productConfig.localDeviceDataRoot).toBe(path.join(root,"devices","local"));
 expect(globalHome()).toBe(home);
 expect(fs.existsSync(root)).toBe(false);
});
it("relative YAML data paths resolve from the repository root rather than backend cwd", async () => {
 vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT",undefined);
 fs.writeFileSync(config,"data_root: ./anywhere-dev\ndevices:\n  local_data_root: ./isolated-device\n");
 const {productConfig}=await import("./config");
 expect(productConfig.dataRoot).toBe(path.resolve(__dirname,"../../anywhere-dev"));
 expect(productConfig.localDeviceDataRoot).toBe(path.resolve(__dirname,"../../isolated-device"));
});
it("explicit product isolation cannot inherit the YAML local device root", async () => {
 fs.writeFileSync(config,JSON.stringify({data_root:"~/app-profile",devices:{local_data_root:"~/app-devices"}}));
 const {productConfig}=await import("./config");
 expect(productConfig.dataRoot).toBe(path.join(directory,"data"));
 expect(productConfig.localDeviceDataRoot).toBe(path.join(directory,"data","devices","local"));
});
it("persistent config is read only from the explicitly selected profile", async () => {
 const home=path.join(directory,"home"),root=path.join(directory,"data");
 fs.mkdirSync(path.join(home,".anywhere-code"),{recursive:true});fs.mkdirSync(root);
 fs.writeFileSync(path.join(home,".anywhere-code","product.yaml"),"invalid: [");
 fs.writeFileSync(path.join(root,"product.yaml"),"server:\n  port: 19876\n");
 vi.spyOn(os,"homedir").mockReturnValue(home);vi.stubEnv("HOME",home);vi.stubEnv("ANYWHERE_PRODUCT_CONFIG",undefined);
 const {productConfig}=await import("./config");
 expect(productConfig.port).toBe(19876);expect(productConfig.dataRoot).toBe(root);
});
it.each(["development", "production"])("%s without an explicit root reads home/.anywhere-code-dev and never the App profile", async (mode) => {
 const home=path.join(directory,"home"),root=path.join(home,".anywhere-code-dev");
 fs.mkdirSync(path.join(home,".anywhere-code"),{recursive:true});fs.mkdirSync(root);
 fs.writeFileSync(path.join(home,".anywhere-code","product.yaml"),"invalid: [");
 fs.writeFileSync(path.join(root,"product.yaml"),"server:\n  port: 19875\n");
 vi.spyOn(os,"homedir").mockReturnValue(home);vi.stubEnv("HOME",home);
 vi.stubEnv("NODE_ENV",mode);vi.stubEnv("ANYWHERE_PRODUCT_CONFIG",undefined);vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT",undefined);
 const {productConfig}=await import("./config");
 expect(productConfig.port).toBe(19875);expect(productConfig.dataRoot).toBe(root);
 expect(productConfig.localDeviceDataRoot).toBe(path.join(root,"devices","local"));
});
it.each(["development", "production"])("%s reads the App profile only when its root is explicit", async (mode) => {
 const home=path.join(directory,"home"),root=path.join(home,".anywhere-code");
 fs.mkdirSync(path.join(home,".anywhere-code-dev"),{recursive:true});fs.mkdirSync(root);
 fs.writeFileSync(path.join(home,".anywhere-code-dev","product.yaml"),"invalid: [");
 fs.writeFileSync(path.join(root,"product.yaml"),"server:\n  port: 19874\n");
 vi.spyOn(os,"homedir").mockReturnValue(home);vi.stubEnv("HOME",home);
 vi.stubEnv("NODE_ENV",mode);vi.stubEnv("ANYWHERE_PRODUCT_CONFIG",undefined);vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT",root);
 const {productConfig}=await import("./config");
 expect(productConfig.port).toBe(19874);expect(productConfig.dataRoot).toBe(root);
 expect(productConfig.localDeviceDataRoot).toBe(path.join(root,"devices","local"));
});
it("repository development YAML defaults to the isolated home hidden profile", async () => {
 const home=path.join(directory,"home");fs.mkdirSync(home);
 vi.spyOn(os,"homedir").mockReturnValue(home);vi.stubEnv("HOME",home);
 vi.stubEnv("ANYWHERE_PRODUCT_CONFIG",path.resolve(__dirname,"../../config/product-dev.yaml"));
 vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT",undefined);
 const {productConfig}=await import("./config");
 expect(productConfig.dataRoot).toBe(path.join(home,".anywhere-code-dev"));
 expect(productConfig.localDeviceDataRoot).toBe(path.join(home,".anywhere-code-dev","devices","local"));
 expect(fs.existsSync(path.join(home,".anywhere-code-dev"))).toBe(false);
});
it("an empty device configuration still defaults to the built-in local device and configured product data root", async () => {
 const {productConfig}=await import("./config");
 expect(productConfig.defaultDeviceId).toBe("local");
 expect(productConfig.resourceSourceDeviceId).toBe("local");
 expect(productConfig.deviceInstances).toEqual([]);
 const {catalogueDevices,requireDeviceForEngine}=await import("./services/device-resolver");
 expect(catalogueDevices("alice")).toEqual([expect.objectContaining({device_id:"local",managed_by:"builtin",config:{root_path:path.join(directory,"data","devices","local")}})]);
 expect(requireDeviceForEngine("local","alice").config?.root_path).toBe(productConfig.localDeviceDataRoot);
 expect(state.db.prepare("SELECT count(*) AS n FROM devices").get()).toEqual({n:0});
});
it("keeps the product-global source local regardless of the default workspace or a retired override", async () => {
 fs.writeFileSync(config, "devices:\n  default_device_id: another-device\n  resource_source_device_id: another-device\n");
 const {productConfig}=await import("./config");
 expect(productConfig.defaultDeviceId).toBe("another-device");
 expect(productConfig.resourceSourceDeviceId).toBe("local");
});
it.each(["false", "${ANYWHERE_ALLOW_PRIVATE_HTTP_HOSTS}"])("ignores the retired private HTTP host setting (%s) without rewriting product YAML", async legacyValue => {
  vi.stubEnv("ANYWHERE_ALLOW_PRIVATE_HTTP_HOSTS", undefined);
  vi.stubEnv("FIXTURE_DEFAULT_DEVICE_ID", "another-device");
  const contents = "devices:\n  allow_private_http_hosts: " + legacyValue + "\n  default_device_id: ${FIXTURE_DEFAULT_DEVICE_ID}\n";
  fs.writeFileSync(config, contents);
  const { productConfig } = await import("./config");
  expect(productConfig).not.toHaveProperty("allowPrivateHttpHosts");
  expect(productConfig.defaultDeviceId).toBe("another-device");
  expect(fs.readFileSync(config, "utf8")).toBe(contents);
});
it("repository development YAML derives the local device root from an isolated product data root", async () => {
 const root=path.join(directory,"dev-profile");
 vi.stubEnv("ANYWHERE_PRODUCT_CONFIG",path.resolve(__dirname,"../../config/product-dev.yaml"));
 vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT",root);
 const {productConfig}=await import("./config");
 expect(productConfig.dataRoot).toBe(root);
 expect(productConfig.localDeviceDataRoot).toBe(path.join(root,"devices","local"));
 expect(productConfig.localDeviceDataRoot).not.toBe(path.join(os.homedir(), ".anywhere-code-dev", "devices", "local"));
});
it("product storage and the intrinsic local device data root can be configured independently", async () => {
 vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT",undefined);
 fs.writeFileSync(config,JSON.stringify({data_root:path.join(directory,"product"),devices:{local_data_root:path.join(directory,"local-device")}}));
 const {productConfig}=await import("./config");
 expect(productConfig.dataRoot).toBe(path.join(directory,"product"));
 expect(productConfig.localDeviceDataRoot).toBe(path.join(directory,"local-device"));
 const {requireDeviceForEngine}=await import("./services/device-resolver");
 expect(requireDeviceForEngine("local","alice").config?.root_path).toBe(path.join(directory,"local-device"));
 expect(state.db.prepare("SELECT count(*) AS n FROM devices").get()).toEqual({n:0});
});
it.each(["agent_access: false","agent_access: true","process_sandbox: false","process_sandbox: true","sandbox_enabled: false","timeouts: {}","resources_read_only: true"])("actual YAML config loading rejects retired device flag %s",async(flag)=>{
 fs.writeFileSync(config,validLocal+`      ${flag}\n`);
 await expect(import("./config")).rejects.toThrow(new RegExp(flag.split(":")[0]));
});
it("valid local/http deployment roots and both catalogue routes remain consistent",async()=>{
 fs.writeFileSync(config,validLocal+"    - device_id: remote\n      name: Remote\n      type: http\n      endpoints:\n        base_url: https://device.example\n        root_path: /remote/root\n");
 const {productConfig}=await import("./config");
 expect(productConfig.deviceInstances[0].config).toEqual({root_path:path.join(directory,"files")});
 expect(productConfig.deviceInstances[1].endpoints).toEqual({base_url:"https://device.example",root_path:"/remote/root"});
 const {catalogueDevices}=await import("./services/device-resolver");const catalogue=catalogueDevices("alice");
 for(const item of catalogue){expect(item.sandbox_enabled).toBe(true);expect(item).not.toHaveProperty("agent_access");expect(item).not.toHaveProperty("process_sandbox");}
 const express=(await import("express")).default;const request=(await import("supertest")).default;const router=(await import("./routes/devices")).default;
 const app=express();app.use(express.json(),router);
 const get=await request(app).get("/").set("X-User-Id","alice");const post=await request(app).post("/list").set("X-User-Id","alice").send({});
 expect(get.status).toBe(200);expect(post.status).toBe(200);expect(get.body.items).toEqual(post.body.devices);
});
it("the plural engine entry fails explicitly instead of selecting its first address",async()=>{
 vi.stubEnv("ANYWHERE_ENGINE_URLS","http://first.example,http://second.example");
 await expect(import("./config")).rejects.toThrow(/retired.*ANYWHERE_ENGINE_URL/);
});
it.each(["ANYWHERE_ENGINE_URLS"])("explicit canonical single engine URL takes priority over %s with a diagnostic",async(key)=>{
 vi.stubEnv("ANYWHERE_ENGINE_URL","http://single.example:8787");vi.stubEnv(key,"http://old-first.example,http://old-second.example");
 const warning=vi.spyOn(console,"warn").mockImplementation(()=>{});
 try{const {productConfig}=await import("./config");expect(productConfig.engineUrl).toBe("http://single.example:8787");expect(warning.mock.calls.flat().join(" ")).toMatch(/ENGINE_URLS/);}
 finally{warning.mockRestore();}
});
it.each(["http://first.example,http://second.example","ftp://engine.example","not-an-address"])("single engine config rejects a non-current URL %s",async(value)=>{
 vi.stubEnv("ANYWHERE_ENGINE_URL",value);await expect(import("./config")).rejects.toThrow(/ENGINE_URL/);
});


it("canonical single engine URL remains a valid current configuration",async()=>{
 vi.stubEnv("ANYWHERE_ENGINE_URL","https://engine.example:8787");
 const {productConfig}=await import("./config");expect(productConfig.engineUrl).toBe("https://engine.example:8787");
});

it.each([{"X-Required-Tenant":"secret-fixture"},{"Content-Type":"text/plain"}])("deployment device rejects non-current HTTP headers without exposing secrets %j",async(headers)=>{
 fs.writeFileSync(config,JSON.stringify({devices:{instances:[{device_id:"http",name:"HTTP",type:"http",endpoints:{base_url:"https://device.example",headers:{Authorization:"Bearer auth-fixture",...headers}}}]}}));
 await expect(import("./config")).rejects.toMatchObject({code:"DEVICE_UNSUPPORTED"});
});

it("default identity uses the OS account and scopes current routes away from another owner",async()=>{
 const account=os.userInfo();vi.spyOn(os,"userInfo").mockReturnValue({...account,username:"system-login-fixture"});
 vi.stubEnv("ANYWHERE_DEFAULT_USER_ID",undefined);
 const {productConfig}=await import("./config");expect(productConfig.auth.defaultUserId).toBe("system-login-fixture");
 const {defaultUserId}=await import("./services/default-user");expect(defaultUserId()).toBe("system-login-fixture");
 state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES('old','agent_default','previous-owner','Previous','now','now'),('current','agent_default@system-login-fixture','system-login-fixture','Current','now','now')").run();
 const express=(await import("express")).default;const request=(await import("supertest")).default;const app=express();app.use(express.json());
 app.use("/api/sessions",(await import("./routes/sessions")).default);app.use("/api/auth",(await import("./routes/auth")).default);
 const me=await request(app).get("/api/auth/me");expect(me.status).toBe(200);expect(me.body.user.userId).toBe("system-login-fixture");
 const sessions=await request(app).get("/api/sessions");expect(sessions.status).toBe(200);expect(JSON.stringify(sessions.body)).toContain('Current');expect(JSON.stringify(sessions.body)).not.toContain('Previous');
 expect(state.db.prepare("SELECT owner_user_id FROM sessions WHERE id='old'").get()).toEqual({owner_user_id:"previous-owner"});
 const {ownerDefaultAgentId}=await import("./services/agent-service");expect(ownerDefaultAgentId(defaultUserId())).toBe("agent_default@system-login-fixture");
});
it("OS account lookup failure is explicit unless a current override is configured",async()=>{
 vi.spyOn(os,"userInfo").mockImplementation(()=>{throw new Error("fixture missing account");});vi.stubEnv("ANYWHERE_DEFAULT_USER_ID",undefined);
  await expect(import("./config")).rejects.toThrow(/OS login user|DEFAULT_USER_ID/);
 vi.resetModules();vi.stubEnv("ANYWHERE_DEFAULT_USER_ID","configured-owner");
 expect((await import("./config")).productConfig.auth.defaultUserId).toBe("configured-owner");
});


it("HTTP deployment config.root_path is propagated without backend-host path expansion", async () => {
 fs.writeFileSync(config, JSON.stringify({devices:{instances:[{device_id:"remote",name:"Remote",type:"http",config:{root_path:"D:\\Agent\\data"},endpoints:{base_url:"https://device.example"}}]}}));
 const {productConfig}=await import("./config");
 expect(productConfig.deviceInstances[0].config?.root_path).toBe("D:\\Agent\\data");
 const {requireDeviceForEngine}=await import("./services/device-resolver");
 expect(requireDeviceForEngine("remote", "alice").config?.root_path).toBe("D:\\Agent\\data");
});

it("HTTP deployment without a data root fails during configuration loading", async () => {
 fs.writeFileSync(config, JSON.stringify({devices:{instances:[{device_id:"remote",name:"Remote",type:"http",endpoints:{base_url:"https://device.example"}}]}}));
 await expect(import("./config")).rejects.toThrow(/root_path/);
});
