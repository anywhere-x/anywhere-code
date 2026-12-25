import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { loadEnvironmentKey } from "./session-device-env-crypto";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { CURRENT_SCHEMA_VERSION, SCHEMA_SQL } from "../db/schema";
import { createAgentDeviceEnvironmentService, AGENT_ENV_LIMITS } from "./agent-device-env";

let db: Database.Database;
let root: string;
let service: ReturnType<typeof createAgentDeviceEnvironmentService>;
const seal = vi.fn(async (_value: string) => ({ $enc: "transport-ciphertext" }));
const device = (id: string, owner: string) => {
  if (!((owner === "alice" && ["local", "remote", "windows", "secure-shell"].includes(id)) || (owner === "bob" && id === "local"))) throw Object.assign(new Error("device unavailable"), { status: 400, code: "VALIDATION_FAILED" });
  return { device_id: id, name: id, description: "", type: id === "local" ? "local" : id === "secure-shell" ? "ssh" : "http", config: { os: id === "windows" ? "windows" : "linux" } };
};
beforeEach(() => {
  db = new Database(":memory:"); db.exec(SCHEMA_SQL);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "managed-agent-env-")); seal.mockClear();
  service = createAgentDeviceEnvironmentService({ db: () => db, dataRoot: () => root, resolveDevice: device,
    catalogue: owner => (owner === "alice" ? ["local", "remote", "windows", "secure-shell"] : ["local"]).map(id => ({ device_id: id, enabled: true, type: id === "secure-shell" ? "ssh" : undefined })), seal });
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
const save = (scope: "public" | "device", env: unknown, device_id?: string, owner = "alice") => service.replaceAgentDeviceEnvironment(owner, { scope, env, ...(device_id ? { device_id } : {}) });
function stored(scope: "public" | "device", id = "local") {
  return (scope === "public" ? db.prepare("SELECT public_env_json AS env_json FROM agent_exec_env_settings WHERE owner_user_id='alice'").get()
    : db.prepare("SELECT env_json FROM device_exec_env WHERE owner_user_id='alice' AND device_id=?").get(id)) as { env_json: string };
}

describe("managed Agent execution environment", () => {
  it("applies public values to every selected device, then exact device overrides, without needing a session", async () => {
    save("public", { COMMON: "all", NODE_ENV: "test", EMPTY: "" });
    save("device", { NODE_ENV: "development", LOCAL: "only here" }, "local");
    expect(await service.sealAgentDeviceEnvironments("alice", ["local", "remote"])).toEqual({
      local: { env: { COMMON: "all", NODE_ENV: "development", EMPTY: "", LOCAL: "only here" } },
      remote: { env: { COMMON: "all", NODE_ENV: "test", EMPTY: "" } },
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });
  it("isolates owners and device lists, including a shared local ID", async () => {
    save("public", { OWNER: "alice" }); save("device", { SPECIFIC: "remote" }, "remote");
    save("public", { OWNER: "bob" }, undefined, "bob");
    expect(await service.sealAgentDeviceEnvironments("bob", ["local"])).toEqual({ local: { env: { OWNER: "bob" } } });
    expect(await service.sealAgentDeviceEnvironments("alice", ["local"])).toEqual({ local: { env: { OWNER: "alice" } } });
    expect(() => save("device", { X: "x" }, "remote", "bob")).toThrow("unavailable");
  });
  it("lists, stores and seals SSH environment overrides under the owner and catalogue id", async () => {
    save("public", { COMMON: "all", SITE: "fallback" });
    save("device", { SITE: "ssh-only", TOKEN: { secret: true, value: "ssh-env-secret" } }, "secure-shell");
    expect(service.getAgentDeviceEnvironments("alice").devices).toContainEqual({ device_id: "secure-shell", env: { SITE: { secret: false, value: "ssh-only" }, TOKEN: { secret: true, has_value: true } } });
    expect(service.getAgentDeviceEnvironments("bob").devices.map(item => item.device_id)).not.toContain("secure-shell");
    expect(stored("device", "secure-shell").env_json).not.toContain("ssh-env-secret");
    expect(await service.sealAgentDeviceEnvironments("alice", ["secure-shell"])).toEqual({ "secure-shell": { env: { COMMON: "all", SITE: "ssh-only", TOKEN: { $enc: "transport-ciphertext" } } } });
    await expect(service.sealAgentDeviceEnvironments("bob", ["secure-shell"])).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
  it("encrypts secrets at rest, masks them, and reseals only the winning merged values", async () => {
    save("public", { API_KEY: { secret: true, value: "public-secret" }, EMPTY_SECRET: { secret: true, value: "" } });
    save("device", { API_KEY: "device-public" }, "local");
    expect(stored("public").env_json).not.toContain("public-secret");
    expect(service.getAgentDeviceEnvironments("alice").public_env).toEqual({ API_KEY: { secret: true, has_value: true }, EMPTY_SECRET: { secret: true, has_value: true } });
    expect(await service.sealAgentDeviceEnvironments("alice", ["local"])).toEqual({ local: { env: { API_KEY: "device-public", EMPTY_SECRET: { $enc: "transport-ciphertext" } } } });
    expect(seal).toHaveBeenCalledExactlyOnceWith("");
    await service.sealAgentDeviceEnvironments("alice", ["remote"]);
    expect(seal).toHaveBeenCalledWith("public-secret");
  });
  it("keep preserves only an existing key in the exact scope, owner and device", async () => {
    save("public", { SECRET: { secret: true, value: "kept" } });
    expect(() => save("device", { SECRET: { keep: true } }, "local")).toThrow("scope");
    save("public", { SECRET: { keep: true }, ADDED: "yes" });
    await service.sealAgentDeviceEnvironments("alice", ["local"]);
    expect(seal).toHaveBeenCalledWith("kept");
    save("device", { DEV: { secret: true, value: "local-secret" } }, "local");
    expect(() => save("device", { DEV: { keep: true } }, "remote")).toThrow("scope");
  });
  it("binds ciphertext to public/device/name/owner identities", async () => {
    save("public", { SECRET: { secret: true, value: "never-copy" } });
    save("device", { SECRET: { secret: true, value: "device-value" } }, "local");
    const fromPublic = JSON.parse(stored("public").env_json);
    db.prepare("UPDATE device_exec_env SET env_json=? WHERE owner_user_id='alice' AND device_id='local'").run(JSON.stringify(fromPublic));
    await expect(service.sealAgentDeviceEnvironments("alice", ["local"])).rejects.toMatchObject({ code: "ENV_SECRET_UNAVAILABLE" });
  });
  it.each(["owner", "device", "name"] as const)("rejects ciphertext moved to a different %s", async changed => {
    save("device", { SECRET: { secret: true, value: "bound-value" } }, "local");
    const original = JSON.parse(stored("device").env_json);
    if (changed === "owner") {
      db.prepare("INSERT INTO device_exec_env VALUES('bob','local',?,'now')").run(JSON.stringify(original));
      await expect(service.sealAgentDeviceEnvironments("bob", ["local"])).rejects.toMatchObject({ code: "ENV_SECRET_UNAVAILABLE" });
    } else if (changed === "device") {
      db.prepare("INSERT INTO device_exec_env VALUES('alice','remote',?,'now')").run(JSON.stringify(original));
      await expect(service.sealAgentDeviceEnvironments("alice", ["remote"])).rejects.toMatchObject({ code: "ENV_SECRET_UNAVAILABLE" });
    } else {
      db.prepare("UPDATE device_exec_env SET env_json=? WHERE owner_user_id='alice' AND device_id='local'").run(JSON.stringify({ RENAMED: original.SECRET }));
      await expect(service.sealAgentDeviceEnvironments("alice", ["local"])).rejects.toMatchObject({ code: "ENV_SECRET_UNAVAILABLE" });
    }
  });
  it("rerunning the baseline preserves session rows without promoting their scope", () => {
    db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES('old','m','alice','now','now')").run();
    db.prepare("INSERT INTO session_device_exec_env VALUES('alice','old','local',?,'now')").run('{"OLD":{"secret":false,"value":"old"}}');
    db.exec(SCHEMA_SQL); db.exec(SCHEMA_SQL);
    expect(db.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
    expect(db.prepare("SELECT env_json FROM session_device_exec_env").get()).toEqual({ env_json: '{"OLD":{"secret":false,"value":"old"}}' });
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_exec_env_settings").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM device_exec_env").get()).toEqual({ n: 0 });
  });
  it("clears device overrides back to public and clears public values explicitly", async () => {
    save("public", { VALUE: "base" }); save("device", { VALUE: "override" }, "local"); save("device", {}, "local");
    expect(await service.sealAgentDeviceEnvironments("alice", ["local"])).toEqual({ local: { env: { VALUE: "base" } } });
    save("public", {}); expect(await service.sealAgentDeviceEnvironments("alice", ["local"])).toEqual({});
  });
  it("never reads or promotes legacy session values", async () => {
    db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES('old','m','alice','now','now')").run();
    db.prepare("INSERT INTO session_device_exec_env VALUES('alice','old','local',?,'now')").run(JSON.stringify({ LEGACY: { secret: false, value: "old-only" } }));
    expect(await service.sealAgentDeviceEnvironments("alice", ["local"])).toEqual({});
    expect(service.getAgentDeviceEnvironments("alice").public_env).toEqual({});
  });
  it("does not regenerate a lost key while any legacy or managed secret remains", () => {
    save("public", { SECRET: { secret: true, value: "sealed" } });
    fs.unlinkSync(path.join(root, "secrets", "session-device-env.key"));
    expect(() => save("device", { NEW: { secret: true, value: "new" } }, "local")).toThrow("missing");
    expect(fs.existsSync(path.join(root, "secrets", "session-device-env.key"))).toBe(false);
  });
  it("handles prototype-looking variable names as data without inherited keep keys", async () => {
    expect(() => save("public", JSON.parse('{"constructor":{"keep":true}}'))).toThrow("scope");
    save("public", JSON.parse('{"constructor":"yes","__proto__":"safe"}'));
    expect(await service.sealAgentDeviceEnvironments("alice", ["local"])).toEqual({ local: { env: JSON.parse('{"constructor":"yes","__proto__":"safe"}') } });
  });
  it.each([null, [], { X: 2 }, { X: null }, { X: { value: "x" } }, { X: { secret: true, value: "x", extra: true } }, { "BAD\0NAME": "x" }, { "": "empty" }, { "BAD=NAME": "value" }, { "$enc": "value" }, { "$secret": "value" }, { X: "nul\0value" }])("rejects invalid payload without writing %j", value => {
    expect(() => save("public", value)).toThrow();
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_exec_env_settings").get()).toEqual({ n: 0 });
  });
  it("merges Windows names case-insensitively while rejecting ambiguous names in each source", async () => {
    save("public", { PATH: "common" }); save("device", { Path: "specific" }, "windows");
    expect(await service.sealAgentDeviceEnvironments("alice", ["windows"])).toEqual({ windows: { env: { Path: "specific" } } });
    expect(() => save("device", { PATH: "a", Path: "b" }, "windows")).toThrow("collide");
  });
  it('preserves literal and empty values without creating a key', async () => {
    const values = { LITERAL: "$HOME ' \\ spaces", EMPTY: "" };
    save('device', values, 'local');
    expect(await service.sealAgentDeviceEnvironments('alice', ['local'])).toEqual({ local: { env: values } });
    expect(fs.existsSync(path.join(root, 'secrets'))).toBe(false);
  });
  it('enforces the declared count, per-value and total byte limits before writing', () => {
    expect(() => save('public', { A: 'x'.repeat(AGENT_ENV_LIMITS.valueBytes + 1) })).toThrow('limits');
    expect(() => save('public', Object.fromEntries(Array.from({ length: 257 }, (_, n) => [`V${n}`, 'x'])))).toThrow('256');
    expect(() => save('public', Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`V${n}`, 'x'.repeat(64 * 1024)])))).toThrow('1 MiB');
    expect(stored('public')).toBeUndefined();
  });
  it.each(['$enc', '$secret', 'BAD=NAME'])('rejects a reserved or corrupt stored key %s without echoing its value', name => {
    save('device', { KEY: 'original' }, 'local');
    const marker = 'private-test-marker';
    db.prepare('UPDATE device_exec_env SET env_json=?').run(JSON.stringify({ [name]: { secret: false, value: marker } }));
    expect(() => service.getAgentDeviceEnvironments('alice')).toThrow('unavailable');
    expect(() => service.getAgentDeviceEnvironments('alice')).not.toThrow(marker);
  });
  it.each([{ BAD: { secret: false, value: 'x', unknown: true } },
    { KEY: { secret: true, version: 1, nonce: 'invalid', tag: 'invalid', ciphertext: 'invalid', extra: true } }])('rejects corrupt device environment records %j', corrupt => {
    save('device', { KEY: 'original' }, 'local');
    db.prepare('UPDATE device_exec_env SET env_json=?').run(JSON.stringify(corrupt));
    expect(() => service.getAgentDeviceEnvironments('alice')).toThrow('unavailable');
  });
  it('legacy ciphertext cannot trigger key replacement or leak into an Agent configuration', async () => {
    db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES('old','m','alice','now','now')").run();
    db.prepare("INSERT INTO session_device_exec_env VALUES('alice','old','local',?,'now')").run(JSON.stringify({ OLD: { secret: true } }));
    await expect(service.sealAgentDeviceEnvironments('alice', ['local'])).resolves.toEqual({});
    expect(() => save('public', { NEW: { secret: true, value: 'new' } })).toThrow('missing');
    expect(fs.existsSync(path.join(root, 'secrets', 'session-device-env.key'))).toBe(false);
    db.pragma('foreign_keys = ON');
    db.prepare("DELETE FROM sessions WHERE id='old'").run();
    expect(db.prepare('SELECT 1 FROM session_device_exec_env').get()).toBeUndefined();
  });
  it("publishes one complete key under concurrent independent processes", async () => {
    const moduleUrl = new URL("./session-device-env-crypto.ts", import.meta.url).href;
    const backendRoot = fileURLToPath(new URL("../../", import.meta.url));
    const script = `import {loadEnvironmentKey} from ${JSON.stringify(moduleUrl)}; import {createHash} from 'node:crypto'; const key=loadEnvironmentKey(process.argv[1],()=>false);process.stdout.write(createHash('sha256').update(key).digest('hex'));`;
    const commands = await Promise.allSettled(Array.from({ length: 6 }, () =>
      promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, root],
        { cwd: backendRoot, windowsHide: true })));
    const results = commands.map(command => {
      if (command.status === "rejected") throw command.reason;
      return command.value;
    });
    expect(new Set(results.map(result => result.stdout)).size).toBe(1);
    expect(results[0].stdout).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.readdirSync(path.join(root, "secrets"))).toEqual(["session-device-env.key"]);
  });
  it('reopens the same key across managed service instances', async () => {
    save('device', { KEY: { secret: true, value: 'survives-reopen' } }, 'local');
    const first = loadEnvironmentKey(root, () => true);
    const reopened = createAgentDeviceEnvironmentService({ db: () => db, dataRoot: () => root,
      resolveDevice: device, catalogue: () => [{ device_id: 'local' }], seal });
    await reopened.sealAgentDeviceEnvironments('alice', ['local']);
    expect(seal).toHaveBeenCalledWith('survives-reopen');
    expect(first.equals(loadEnvironmentKey(root, () => true))).toBe(true);
  });
  it("captures all device settings before asynchronous sealing yields", async () => {
    save("public", { SECRET: { secret: true, value: "old-common" } }); save("device", { VALUE: "old-remote" }, "remote");
    let release!: () => void;
    seal.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ $enc: "sealed" }); }));
    const pending = service.sealAgentDeviceEnvironments("alice", ["local", "remote"]);
    save("device", { VALUE: "new-remote" }, "remote"); release();
    const result = await pending;
    expect(result.remote.env.VALUE).toBe("old-remote");
  });
});

it("stages public edits without losing other names, preserves device overrides and refuses stale edits", async () => {
  save("public", { KEEP: "literal", REPLACE: { secret: true, value: "synthetic-old" } });
  save("device", { REPLACE: "override" }, "remote");
  const edit = await service.prepareEnvironmentEdit("alice", { scope: "public", keys: ["REPLACE", "ADD"] },
    { REPLACE: "synthetic-new", ADD: "synthetic-add" }, ["local", "remote"]);
  expect(service.getAgentDeviceEnvironments("alice").public_env).not.toHaveProperty("ADD");
  expect(edit.environments.remote.env.REPLACE).toBe("override");
  expect(edit.environments.local.env).toEqual({ KEEP: "literal", REPLACE: { $enc: "transport-ciphertext" }, ADD: { $enc: "transport-ciphertext" } });
  edit.save();
  expect(stored("public").env_json.includes("synthetic-")).toBe(false);
  expect(service.terminalEnvironment("alice", "local")).toEqual({ KEEP: "literal", REPLACE: "synthetic-new", ADD: "synthetic-add" });
  const stale = await service.prepareEnvironmentEdit("alice", { scope: "public", keys: ["ADD"] }, { ADD: "stale" }, ["local"]);
  save("public", { LATER: "concurrent change" });
  expect(stale.save).toThrow();
  expect(service.terminalEnvironment("alice", "local")).toEqual({ LATER: "concurrent change" });
});
