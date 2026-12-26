import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { IDENTITY_FILE } from "@anywhere-code/local-engine-identity";
import { engineConfigPath, ensureEngineSecrets, writeEngineConfig } from "../src/desktop-config";
import { assertWindowsPrivate } from "./windows-permission-fixture";

test("desktop writes private JSON with shared host identity and loopback product registration", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = writeEngineConfig(dir, 1234);
  assert.equal(first.configPath, path.join(dir, "engine", "engine-config.json"));
  const identityPath = path.join(dir, "engine", IDENTITY_FILE);
  const record = fs.readFileSync(identityPath);
  const assertPrivate = () => {
    if (process.platform === "win32") assertWindowsPrivate([first.configPath]);
    else assert.equal(fs.statSync(first.configPath).mode & 0o777, 0o600);
  };
  assertPrivate();
  if (process.platform !== "win32") fs.chmodSync(first.configPath, 0o644);
  const second = writeEngineConfig(dir, 5678);
  assert.deepEqual(first, second);
  assertPrivate();
  // The shell starts no engine, so the config hands the backend nothing to be told about one.
  assert.equal(Object.hasOwn(first, "env"), false);
  assert.deepEqual(fs.readFileSync(identityPath), record);
  const doc = JSON.parse(fs.readFileSync(second.configPath, "utf8"));
  assert.equal(second.sqlitePath, doc.components.store.config.path);
  assert.equal(doc.server.port, 5678);
  assert.equal(doc.server.host, "127.0.0.1");
  assert.equal(doc.server.local_devices, "allow");
  assert.equal(doc.server.deployment_mode, "single");
  assert.equal(doc.server.allow_archive_delete, true);
  // The engine owns the seven-day default.
  assert.equal(Object.hasOwn(doc.server, "archive_retention_s"), false);
  assert.equal(doc.server.local_runtime.profile_dir, path.join(dir, "engine", "local-runtime"));
  assert.deepEqual(doc.server.local_runtime.scope.read_roots, [path.parse(dir).root]);
  assert.ok(doc.server.local_runtime.scope.operations.includes("mcp.open"));
  assert.ok(doc.server.local_runtime.scope.operations.includes("terminal.resize"));
  assert.equal(Object.hasOwn(doc.server, "node_id"), false);
  assert.equal(Object.hasOwn(doc.server, "deployment_id"), false);
  const material = JSON.parse(record.toString("utf8"));
  assert.equal(doc.server.transport_key, material.transport_private_key_pem);
  assert.equal(doc.server.master_keys.active, "product");
  assert.deepEqual(doc.server.master_keys.keys, [material.master_key]);
  assert.deepEqual(doc.auth, { allow_product_registration: true });
  assert.equal(doc.components.store.config.path, path.join(dir, "engine", "engine.db"));
  assert.equal(fs.existsSync(path.join(dir, "engine", "secrets.json")), false);
});

for (const kind of ["symlink", "hardlink"] as const) test(`desktop rejects an aliased engine config (${kind}) without changing its target`, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-config-link-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  ensureEngineSecrets(dir);
  const target = path.join(dir, "unchanged.txt");
  fs.writeFileSync(target, "fixture");
  const config = engineConfigPath(dir);
  if (kind === "symlink") fs.symlinkSync(target, config, "file");
  else fs.linkSync(target, config);
  assert.throws(() => writeEngineConfig(dir, 5678), /single-link regular file/);
  assert.equal(fs.readFileSync(target, "utf8"), "fixture");
});

test("historical engine without identity refuses key regeneration", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anywhere-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'engine')); fs.writeFileSync(path.join(dir, 'engine', 'engine.db'), 'historical fixture');
  assert.throws(() => ensureEngineSecrets(dir), { code: 'ENGINE_LOCAL_IDENTITY_UNRESOLVED' });
  assert.equal(fs.existsSync(path.join(dir, 'engine', IDENTITY_FILE)), false);
});

test("incomplete persisted identity requires offline recovery without overwriting data", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anywhere-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'engine'));
  const target = path.join(dir, 'engine', IDENTITY_FILE), content = JSON.stringify({ format_version: 1 });
  fs.writeFileSync(target, content);
  assert.throws(() => ensureEngineSecrets(dir), { code: 'ENGINE_LOCAL_IDENTITY_UNAVAILABLE' });
  assert.equal(fs.readFileSync(target, 'utf8'), content);
});
