import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { DEVICE_OPERATION_GRANTS } from '@anywhere-x/device-protocol';

const fixture = vi.hoisted(() => ({ root: '', database: null as Database.Database | null }));
vi.mock('../db', () => ({ getDb: () => fixture.database }));
vi.mock('../config', async importOriginal => {
  const config = await importOriginal<typeof import('../config')>();
  return {
    ...config,
    productConfig: {
      ...config.productConfig,
      get localDeviceDataRoot() { return fixture.root; },
    },
  };
});
vi.mock('../middleware/auth', () => ({ resolveRequestUserId: () => 'fixture-owner' }));
vi.mock('./ssh-device-host', () => ({
  sshDeviceEndpoint: async () => { throw new Error('A Local Device selection must never open an SSH connection'); },
}));
import { createFilesRouter } from '../routes/files';
import gitRouter from '../routes/git';
import devicesRouter from '../routes/devices';
import { SCHEMA_SQL } from '../db/schema';
import { connectProductDevice, terminalDeviceFacts } from './device-runtime-client';
import { closeLocalTerminalRuntime, configureProductLocalRuntimeScope, localProductDevice } from './local-device-runtime';

const context = { kind: 'direct_device' as const, authorization_context_id: 'product-selection' };
const operations = [...DEVICE_OPERATION_GRANTS];
const scope = (read_roots: string[], write_roots: string[], deny_roots: string[] = []) => ({
  operations, read_roots, write_roots, deny_roots, allow_unsandboxed: false,
});
const denied = { code: 'PERMISSION_DENIED' };
const unsupported = { code: 'DEVICE_UNSUPPORTED' };

beforeEach(() => {
  fixture.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'product-rust-local-')));
  fixture.database = new Database(':memory:');
  fixture.database.exec(SCHEMA_SQL);
});
afterEach(async () => {
  try { await closeLocalTerminalRuntime(); }
  finally {
    fixture.database?.close();
    fixture.database = null;
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

it('reads from a scoped workspace and keeps stable identity across restart', async () => {
  const workspace = path.join(fixture.root, 'workspace');
  fs.mkdirSync(workspace);
  const bytes = Buffer.from('Rust · scoped read\0\n');
  fs.writeFileSync(path.join(workspace, 'fixture'), bytes);
  configureProductLocalRuntimeScope({ ...scope([workspace], []), operations: ["capabilities", "file.stat", "file.read"] });

  const connect = () => connectProductDevice('local', 'fixture-owner', workspace, {
    authorizationContextId: context.authorization_context_id,
  });
  const device = await connect();
  const facts = await terminalDeviceFacts(device);
  // The Device reports the protocol the installed SDK speaks (DV-26); a literal here would pass
  // against a stale SDK and fail on the next version for the wrong reason.
  expect(facts).toMatchObject({ protocol_version: DEVICE_PROTOCOL_VERSION, request_dedupe: false, file_create_new: false });
  expect(facts).not.toHaveProperty('operations');
  expect(Buffer.from((await device.files.read('fixture')).bytes)).toEqual(bytes);
  expect(Buffer.from((await device.files.read('fixture', { offset: 1, length: 3 })).bytes)).toEqual(bytes.subarray(1, 4));
  await expect(device.files.write('fixture', Buffer.from('blocked'), { requestId: 'denied-write' })).rejects.toMatchObject({
    ...denied, request_id: 'denied-write', dispatch_stage: 'not_sent', result_certainty: 'not_executed',
  });
  await expect(device.exec('printf unreachable', { apply_sandbox: true })).rejects.toMatchObject(denied);
  expect(fs.readFileSync(path.join(workspace, 'fixture'))).toEqual(bytes);

  await closeLocalTerminalRuntime();
  const restarted = await connect();
  const restartedFacts = await terminalDeviceFacts(restarted);
  expect(restartedFacts.device_id).toBe(facts.device_id);
  expect(restartedFacts).toHaveProperty('runtime_instance_id', expect.any(String));
  expect(restartedFacts).not.toHaveProperty('runtime_instance_id', facts.runtime_instance_id);
  expect(Buffer.from((await restarted.files.read('fixture')).bytes)).toEqual(bytes);
}, 30_000);

it('queries each workspace through the Rust Local Device under the product host scope', async () => {
  const hostRoot = process.platform === 'win32' ? path.parse(fixture.root).root : '/';
  configureProductLocalRuntimeScope({ ...scope([hostRoot], [hostRoot]), allow_unsandboxed: true });
  const app = express();
  app.use('/api/git', gitRouter);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(fixture.root, 'gitconfig');
  for (const [branch, changed] of [['first-workspace', 1], ['second-workspace', 2]] as const) {
    const workspace = path.join(fixture.root, branch);
    fs.mkdirSync(workspace);
    execFileSync('git', ['init', '--quiet', `--initial-branch=${branch}`, '--template='], { cwd: workspace, env });
    for (let i = 0; i < changed; i++) fs.writeFileSync(path.join(workspace, `fixture-${i}.txt`), 'fixture\n');

    const response = await request(app).get('/api/git/status').query({ device_id: 'local', path: workspace });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ device_id: 'local', path: workspace, state: 'repo', repo_root: workspace.split(path.sep).join('/'), branch, changed });
  }
}, 30_000);

it('expands the project MCP home from the selected Rust Device facts', async () => {
  const workspace = path.join(fixture.root, 'workspace');
  fs.mkdirSync(path.join(workspace, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.agents', 'mcp.json'), JSON.stringify({
    mcpServers: { fixture: { command: 'node', args: ['${userHome}/fixture.mjs'] } },
  }));
  configureProductLocalRuntimeScope(scope([workspace], []));
  const connect = () => connectProductDevice('local', 'fixture-owner', workspace, {
    authorizationContextId: context.authorization_context_id,
  });
  const facts = await terminalDeviceFacts(await connect());
  const home = facts.directories.home;
  expect(home).toEqual(expect.any(String));
  const { scanDeviceProjectResources } = await import('./device-project-resources');
  const resources = await scanDeviceProjectResources(workspace, 'local', 'fixture-owner');
  expect(resources.mcps).toEqual([expect.objectContaining({ name: 'fixture', args: [`${home}/fixture.mjs`] })]);
}, 30_000);

it('checks resolved targets inside the product scope without making a working root a grant', async () => {
  const granted = path.join(fixture.root, 'granted');
  const deniedTree = path.join(granted, 'denied');
  const outside = path.join(fixture.root, 'outside');
  fs.mkdirSync(deniedTree, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(granted, 'fixture'), 'permitted');
  fs.writeFileSync(path.join(deniedTree, 'fixture'), 'denied fixture');
  fs.writeFileSync(path.join(outside, 'fixture'), 'outside fixture');
  configureProductLocalRuntimeScope(scope([granted], [granted], [deniedTree]));
  const connect = () => localProductDevice(granted, context);
  const device = await connect();
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outside, path.join(granted, 'outside-link'), linkType);
  fs.symlinkSync(deniedTree, path.join(granted, 'deny-link'), linkType);
  fs.symlinkSync(granted, path.join(deniedTree, 'back-link'), linkType);
  fs.symlinkSync(granted, path.join(outside, 'granted-link'), linkType);
  expect(Buffer.from((await device.files.read('fixture')).bytes).toString()).toBe('permitted');
  expect(Buffer.from((await device.files.read(path.join(outside, 'granted-link', 'fixture'))).bytes).toString()).toBe('permitted');
  expect((await device.files.list('.')).entries).not.toContainEqual(expect.objectContaining({ name: 'denied' }));
  await expect(device.files.stat('denied/fixture')).rejects.toMatchObject(denied);
  await expect(device.files.stat('deny-link/fixture', { withHash: true })).rejects.toMatchObject(denied);
  await expect(device.files.read('deny-link/fixture')).rejects.toMatchObject(denied);
  await expect(device.files.read('deny-link/back-link/fixture')).rejects.toMatchObject(denied);
  await expect(device.files.read('outside-link/fixture')).rejects.toMatchObject(denied);
  await expect(device.files.read('fixture', { root: outside })).rejects.toMatchObject(denied);
  const rebound = device.withContext({ ...context, authorization_context_id: 'rebound-selection' }).withRoot(outside);
  await expect(rebound.files.read('fixture')).rejects.toMatchObject(denied);
  await expect(device.files.delete('.')).rejects.toMatchObject(denied);
  await expect(device.files.move('fixture', 'denied/moved')).rejects.toMatchObject(denied);
  await expect(device.exec('printf unreachable', { apply_sandbox: false })).rejects.toMatchObject(denied);
  if (process.platform === 'darwin') {
    const policy = { apply_sandbox: true, sandbox_paths: { writable: [granted] } };
    await expect(device.exec('printf sandboxed > sandboxed.txt', policy)).resolves.toMatchObject({ exit_code: 0 });
    const blocked = await device.exec('printf blocked > denied/must-not-exist', policy);
    expect(blocked.exit_code).not.toBe(0);
    expect(fs.readFileSync(path.join(granted, 'sandboxed.txt'), 'utf8')).toBe('sandboxed');
    expect(fs.existsSync(path.join(deniedTree, 'must-not-exist'))).toBe(false);
  }
  expect(fs.readFileSync(path.join(deniedTree, 'fixture'), 'utf8')).toBe('denied fixture');
  expect(fs.readFileSync(path.join(granted, 'fixture'), 'utf8')).toBe('permitted');
}, 30_000);

if (process.platform === 'win32') {
  it('serves ordinary and write-restricted Windows PTYs under the whole-host scope', async () => {
    const windowsRoot = path.parse(fixture.root).root;
    const host = { ...scope([windowsRoot], [windowsRoot]), allow_unsandboxed: true };
    const device = () => localProductDevice(fixture.root, context);
    const terminal = { cwd: fixture.root, cols: 80, rows: 24 };
    configureProductLocalRuntimeScope(host);
    const runtime = await device();
    const opened = await runtime.terminalOpen(undefined, terminal);
    try {
      expect(opened.state).toBe('running');
      await expect(runtime.terminalStatus(opened.terminal_id)).resolves.toMatchObject({ state: 'running' });
    } finally { await runtime.terminalClose(opened.terminal_id); }
    await expect(runtime.exec('Write-Output not-run', { apply_sandbox: false })).resolves.toMatchObject({ exit_code: 0 });
    const ready = await runtime.localCapabilities();
    expect(ready.sandbox).toBe('none');
    const allowed = path.join(fixture.root, 'pty-allowed');
    fs.mkdirSync(allowed);
    const restricted = await runtime.terminalOpen(
      'Set-Content -LiteralPath pty-allowed/pty-write.txt allowed -ErrorAction Stop; Set-Content -LiteralPath pty-denied.txt denied -ErrorAction Stop',
      { ...terminal, apply_sandbox: true, sandbox_paths: { writable: [allowed, ready.directories.tmp!] } },
    );
    try {
      let status = await runtime.terminalStatus(restricted.terminal_id);
      const deadline = Date.now() + 10000;
      while (status.state === 'running' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
        status = await runtime.terminalStatus(restricted.terminal_id);
      }
      expect(status).toMatchObject({ state: 'exited', exit_code: 1 });
      expect(fs.readFileSync(path.join(allowed, 'pty-write.txt'), 'utf8').trim()).toBe('allowed');
      expect(fs.existsSync(path.join(fixture.root, 'pty-denied.txt'))).toBe(false);
    } finally { await runtime.terminalClose(restricted.terminal_id); }
    await closeLocalTerminalRuntime();
    configureProductLocalRuntimeScope({ ...host, deny_roots: [path.join(fixture.root, 'denied')] });
    await expect((await device()).terminalOpen(undefined, terminal)).rejects.toMatchObject(denied);
  }, 30_000);

  it('keeps a subdirectory scope restrictive even when unsandboxed execution is allowed', async () => {
    const workspace = path.join(fixture.root, 'scoped-workspace');
    fs.mkdirSync(workspace);
    configureProductLocalRuntimeScope({ ...scope([workspace], [workspace]), allow_unsandboxed: true });
    const device = await localProductDevice(workspace, context);
    await expect(device.exec('Write-Output not-run', { apply_sandbox: false })).rejects.toMatchObject(denied);
    await expect(device.terminalOpen(undefined, { cwd: workspace, cols: 80, rows: 24 })).rejects.toMatchObject(denied);
  }, 30_000);

  it('enforces the native Windows write sandbox through the product Local runtime', async () => {
    const workspace = path.join(fixture.root, 'windows-sandbox');
    const a = path.join(workspace, 'a');
    const b = path.join(workspace, 'b');
    const protectedChild = path.join(workspace, 'do-not-grant');
    for (const root of [a, b, protectedChild]) fs.mkdirSync(root, { recursive: true });
    const drive = path.parse(workspace).root;
    configureProductLocalRuntimeScope(scope([drive], [drive], [protectedChild]));
    const device = await localProductDevice(workspace, context);
    const before = await device.localCapabilities();
    expect(before.sandbox).toBe('none');
    const app = express();
    app.use(express.json(), devicesRouter);
    const probe = () => request(app).post('/test').send({ id: 'builtin:local' });
    const tmp = before.directories.tmp;
    expect(tmp).toEqual(expect.any(String));
    expect(tmp).not.toEqual(os.tmpdir());
    const policy = (writable: string[]) => ({ apply_sandbox: true, sandbox_paths: { writable: [...writable, tmp!] } });
    await expect(device.exec('Set-Content -LiteralPath a/prepared.txt should-not-run', policy([workspace])))
      .rejects.toMatchObject(denied);
    expect(fs.existsSync(path.join(a, 'prepared.txt'))).toBe(false);
    expect((await device.localCapabilities()).sandbox).toBe('none');

    const report = await probe();
    expect(report.status).toBe(200);
    expect(report.body.ok).toBe(true);
    expect(report.body.capabilities).toMatchObject({ sandbox: 'windows-acl-write', sandbox_features: {
      read_deny: false, write_deny: false, multiple_write_roots: true, enforcement: 'partial',
    } });
    const first = await device.exec('Set-Content -LiteralPath a/first.txt first -ErrorAction Stop; Set-Content -LiteralPath b/first.txt first -ErrorAction Stop', policy([a, b]));
    expect(first).toMatchObject({ exit_code: 0 });
    expect(fs.existsSync(path.join(a, 'first.txt'))).toBe(true);
    expect(fs.existsSync(path.join(b, 'first.txt'))).toBe(true);
    const next = await device.exec('Get-Content -LiteralPath b/first.txt; Set-Content -LiteralPath a/next.txt next -ErrorAction Stop; Set-Content -LiteralPath b/next.txt forbidden -ErrorAction Stop', {
      ...policy([a]), sandbox_paths: { writable: [a, tmp!], read_denied: [b] },
    });
    expect(next.output).toContain('first');
    expect(next.exit_code).not.toBe(0);
    expect(fs.existsSync(path.join(a, 'next.txt'))).toBe(true);
    expect(fs.existsSync(path.join(b, 'next.txt'))).toBe(false);

    await expect(device.exec('Set-Content -LiteralPath a/not-run.txt forbidden', {
      apply_sandbox: true, sandbox_paths: { writable: [a, tmp!], write_denied: [path.join(a, 'subtree')] },
    })).rejects.toMatchObject(unsupported);
    expect(fs.existsSync(path.join(a, 'not-run.txt'))).toBe(false);
  }, 30_000);
}

it('authorizes exclusive creation, move and delete by the real parent and named entry', async () => {
  const workspace = path.join(fixture.root, 'workspace');
  const outside = path.join(fixture.root, 'outside');
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  configureProductLocalRuntimeScope(scope([workspace], [workspace]));
  const device = await localProductDevice(workspace, context);
  const payload = Buffer.from('authorized bytes');
  await device.files.mkdir('nested/new');
  await device.files.write('nested/uncreated/file', payload, { createNew: true });
  expect(fs.readFileSync(path.join(workspace, 'nested/uncreated/file'))).toEqual(payload);

  if (process.platform === 'win32') {
    await expect(device.files.write('nested/uncreated/file', payload, { createNew: true, requestId: 'existing-entry' })).rejects.toMatchObject({
      code: 'FILE_CONFLICT', request_id: 'existing-entry', result_certainty: 'not_executed',
    });
    await device.files.delete('nested/uncreated/file');
    expect(fs.existsSync(path.join(workspace, 'nested/uncreated/file'))).toBe(false);
  } else {
    fs.symlinkSync(path.join(outside, 'missing'), path.join(workspace, 'dangling'));
    await expect(device.files.write('dangling', payload, { createNew: true, requestId: 'link-conflict' })).rejects.toMatchObject({
      code: 'FILE_CONFLICT', request_id: 'link-conflict', result_certainty: 'not_executed',
    });
    await device.files.move('dangling', 'moved-link');
    expect(fs.lstatSync(path.join(workspace, 'moved-link')).isSymbolicLink()).toBe(true);
    await device.files.delete('moved-link');
  }

  fs.symlinkSync(outside, path.join(workspace, 'parent-link'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(device.files.write('parent-link/child', payload, { createNew: true })).rejects.toMatchObject(denied);
  expect(fs.readdirSync(outside)).toEqual([]);
}, 30_000);

it('authorizes ordinary writes against the Device-resolved target of a dangling link', async () => {
  const workspace = path.join(fixture.root, 'workspace');
  const outside = path.join(fixture.root, 'outside');
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  configureProductLocalRuntimeScope(scope([workspace], [workspace]));
  const device = await localProductDevice(workspace, context);
  const payload = Buffer.from('authorized bytes');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(workspace, 'existing'), 'original');
    await device.files.write('existing', payload);
    expect(fs.readFileSync(path.join(workspace, 'existing'))).toEqual(payload);
    return;
  }
  fs.symlinkSync(path.join(outside, 'missing'), path.join(workspace, 'dangling'));
  await expect(device.files.write('dangling', payload, { requestId: 'scope-refusal' })).rejects.toMatchObject({
    ...denied, request_id: 'scope-refusal', dispatch_stage: 'not_sent', result_certainty: 'not_executed',
  });
  expect(fs.existsSync(path.join(outside, 'missing'))).toBe(false);
  fs.symlinkSync('new-target', path.join(workspace, 'ordinary-link'));
  await device.files.write('ordinary-link', payload);
  expect(fs.lstatSync(path.join(workspace, 'ordinary-link')).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(path.join(workspace, 'new-target'))).toEqual(payload);
}, 30_000);

it('publishes one exclusive upload and applies the last successful ordinary upload', async () => {
  configureProductLocalRuntimeScope({ ...scope([fixture.root], [fixture.root]), allow_unsandboxed: true });
  const app = express();
  app.use('/files', express.json(), createFilesRouter());
  const upload = (bytes: string, overwrite?: boolean) => {
    const call = request(app).post('/files/upload').field('deviceId', 'local').field('path', 'uploaded');
    if (overwrite !== undefined) call.field('overwrite', String(overwrite));
    return call.attach('file', Buffer.from(bytes), 'fixture.txt');
  };
  const [first, second] = await Promise.all([upload('first', false), upload('second', false)]);
  expect([first.status, second.status].sort()).toEqual([200, 409]);
  expect((first.status === 409 ? first : second).body).toMatchObject({ code: 'FILE_CONFLICT', retryable: false });
  const target = path.join(fixture.root, 'uploaded');
  expect(fs.readFileSync(target, 'utf8')).toBe(first.status === 200 ? 'first' : 'second');
  expect((await upload('explicit replacement', true)).status).toBe(200);
  const replacement = await upload('default replacement');
  expect(replacement.status).toBe(200);
  expect(replacement.body).toMatchObject({ size: 'default replacement'.length, content_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(fs.readFileSync(target, 'utf8')).toBe('default replacement');
  const stat = await request(app).post('/files/stat').send({ deviceId: 'local', path: 'uploaded' });
  expect(stat.status).toBe(200);
  expect(stat.body).toMatchObject({ type: 'file', size: replacement.body.size, content_hash: replacement.body.content_hash });
  const roots = await request(app).post('/files/browser-roots').send({ deviceId: 'local', includeLocations: true });
  expect(roots.status).toBe(200);
  expect(roots.body).toMatchObject({ home: fixture.root, roots: [expect.objectContaining({ path: fixture.root })] });
}, 30_000);
