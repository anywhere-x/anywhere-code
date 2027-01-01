import Database from 'better-sqlite3';
import express from 'express';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DEVICE_OPERATION_GRANTS } from '@anywhere-x/device-protocol';
import type { TerminalStreamEvent } from '@anywhere-x/engine-sdk';
import { SCHEMA_SQL } from '../db/schema';

const fixture = vi.hoisted(() => ({ root: '', db: null as unknown as Database.Database }));
vi.mock('../db', () => ({ getDb: () => fixture.db }));
// The real device catalogue iterates the deployment's device instances (an empty list by
// default), so the mock carries the same shape as the real default config.
vi.mock('../config', () => ({ productConfig: { get localDeviceDataRoot() { return fixture.root; }, get dataRoot() { return fixture.root; }, deviceInstances: [] } }));
vi.mock('../middleware/auth', () => ({ resolveRequestUserId: (req: express.Request) => req.get('X-User-Id') || 'fixture-owner' }));
vi.mock('../services/ssh-device-host', () => ({ sshDeviceEndpoint: () => { throw new Error('Unexpected SSH connection for Local PTY'); } }));
import { closeLocalTerminalRuntime, configureProductLocalRuntimeScope } from '../services/local-device-runtime';
import terminals from './terminals';
import { BUILTIN_LOCAL_DEVICE_ID } from '../services/device-resolver';
import { replaceAgentDeviceEnvironment } from '../services/agent-device-env';

function readOutput(response: Response, offset: number) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let output = '';
  let cursor = offset;
  async function next(): Promise<TerminalStreamEvent | undefined> {
    while (true) {
      const boundary = pending.indexOf('\n\n');
      if (boundary === -1) {
        const chunk = await reader.read();
        if (chunk.done) return undefined;
        pending += decoder.decode(chunk.value, { stream: true });
        continue;
      }
      const data = pending.slice(0, boundary).split('\n').find(line => line.startsWith('data: '));
      pending = pending.slice(boundary + 2);
      if (data) return JSON.parse(data.slice(6)) as TerminalStreamEvent;
    }
  }
  return { reader, next, get output() { return output; }, async waitFor(marker: string) {
    while (!output.includes(marker)) {
      const event = await next();
      if (event?.event !== 'output') throw new Error(`Terminal observation ended before ${marker}`);
      expect(event.base_offset).toBe(cursor);
      const bytes = Buffer.from(event.data_base64, 'base64');
      expect(event.next_offset).toBe(cursor + bytes.length);
      cursor = event.next_offset;
      output += bytes.toString('utf8');
    }
    return cursor;
  } };
}

it('streams a real Local PTY after admission and resumes the same shell after observation cancellation', async () => {
  fixture.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'product-local-pty-')));
  fixture.db = new Database(':memory:');
  const first = new AbortController();
  const resumed = new AbortController();
  const server = express().use(express.json()).use('/api/terminals', terminals).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/terminals`;
    const workspace = path.join(fixture.root, 'workspace');
    const denied = path.join(workspace, 'denied');
    const startup = path.join(workspace, 'startup');
    fs.mkdirSync(denied, { recursive: true });
    fs.mkdirSync(startup);
    fs.writeFileSync(path.join(startup, '.zprofile'), 'export FIXTURE_LOGIN=loaded\n');
    fs.writeFileSync(path.join(startup, '.zshrc'), 'export FIXTURE_INTERACTIVE=loaded\n');
    fixture.db.exec(SCHEMA_SQL);
    fixture.db.prepare(`INSERT INTO sessions (id, agent_id, owner_user_id, workspaces, active_workspace_id, created_at, updated_at)
      VALUES ('session', 'agent', 'fixture-owner', ?, 'ws', 'now', 'now')`).run(JSON.stringify([{ id: 'ws', device_id: 'local', path: workspace }]));
    configureProductLocalRuntimeScope({ operations: [...DEVICE_OPERATION_GRANTS],
      read_roots: [workspace], write_roots: [workspace], deny_roots: [denied], allow_unsandboxed: false });

    const post = (route: string, body: object, controller?: AbortController, owner = 'fixture-owner') => {
      const timeout = AbortSignal.timeout(8000);
      return fetch(`${base}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user-id': owner },
        body: JSON.stringify(body), signal: controller ? AbortSignal.any([controller.signal, timeout]) : timeout });
    };
    const list = () => fetch(`${base}/list?session_id=session`, { signal: AbortSignal.timeout(5000) });
    const open = { session_id: 'session', device_id: 'local', cols: 80, rows: 24 };
    const sandbox = { apply_sandbox: true, sandbox_paths: { writable: [workspace] } };
    if (process.platform === 'win32') {
      // This request covers the host-denied child. It must fail before the shell opens.
      const deniedOpen = await post('open', { ...open, ...sandbox });
      expect(deniedOpen.status).toBe(403);
      expect(await deniedOpen.json()).toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(fixture.db.prepare('SELECT id FROM terminals').all()).toEqual([]);
      return;
    }
    if (process.platform !== 'darwin') {
      const unavailable = await post('open', { ...open, ...sandbox });
      expect(unavailable.status).toBe(400);
      expect(await unavailable.json()).toMatchObject({ code: 'DEVICE_UNSUPPORTED' });
      expect(fixture.db.prepare('SELECT id FROM terminals').all()).toEqual([]);
      return;
    }
    for (const options of [{ apply_sandbox: false }, { ...sandbox, cwd: fixture.root }]) {
      const rejected = await post('open', { ...open, ...options });
      expect({ status: rejected.status, body: await rejected.json() }).toMatchObject({
        status: 403, body: { code: 'PERMISSION_DENIED' },
      });
    }
    expect(fixture.db.prepare('SELECT id FROM terminals').all()).toEqual([]);
    const accountShell = os.userInfo().shell!;
    // The terminal inherits the Device's configured script environment, and that is its
    // only source: the variables are stored through the real settings route, and the open
    // request carries no `env` at all.
    replaceAgentDeviceEnvironment('fixture-owner', { scope: 'device', device_id: BUILTIN_LOCAL_DEVICE_ID, env: {
      HOME: startup, ZDOTDIR: startup, PWD: '/invalid', FIXTURE_PTY_ENV: 'passed',
    } });
    const defaultTerminal = await post('open', { ...open, ...sandbox });
    expect(defaultTerminal.status).toBe(200);
    const { terminal_id: defaultId, cwd } = await defaultTerminal.json();
    expect(cwd).toBe(workspace);
    const defaultOutput = await post('output', { terminal_id: defaultId, follow: true, offset: 0 }, first);
    expect(defaultOutput.status).toBe(200);
    const defaultStream = readOutput(defaultOutput, 0);
    const inspect = `printf '%s%s\\n' 'PTY-' 'BEGIN'; printf '%s\\n' "$$" "$SHELL" "$(pwd -P)" "$PWD" "$FIXTURE_PTY_ENV" "$FIXTURE_LOGIN" "$FIXTURE_INTERACTIVE"; printf '%s%s\\n' 'PTY-' 'END'`;
    expect((await post('input', { terminal_id: defaultId, input_id: 'identity', data_base64: Buffer.from(inspect + '\n').toString('base64') })).status).toBe(200);
    await defaultStream.waitFor('PTY-END');
    const facts = defaultStream.output.replaceAll('\r', '').split('PTY-BEGIN\n')[1].split('\nPTY-END')[0].split('\n');
    expect(facts[0]).toMatch(/^\d+$/);
    const executable = execFileSync('/bin/ps', ['-p', facts[0], '-o', 'comm='], { encoding: 'utf8' }).trim();
    expect(path.basename(executable).replace(/^-/, '')).toBe(path.basename(accountShell));
    expect(facts.slice(1, 5)).toEqual([accountShell, workspace, workspace, 'passed']);
    if (accountShell === '/bin/zsh') expect(facts.slice(5)).toEqual(['loaded', 'loaded']);
    expect((await post('close', { terminal_id: defaultId })).status).toBe(200);
    await defaultStream.reader.cancel();

    const opened = await post('open', { ...open, ...sandbox, command: 'stty -echo && exec /bin/sh -s' });
    expect(opened.status).toBe(200);
    const { terminal_id } = await opened.json();
    const runtimeRow = fixture.db.prepare(`SELECT stable_device_id, runtime_instance_id, runtime_terminal_id, state FROM terminals WHERE id = ?`);
    const identity = runtimeRow.get(terminal_id);
    expect(identity).toMatchObject({ stable_device_id: expect.any(String), runtime_instance_id: expect.any(String),
      runtime_terminal_id: expect.any(String), state: 'running' });

    const follow = async (offset: number, controller: AbortController) => {
      const response = await post('output', { terminal_id, follow: true, offset }, controller);
      // The route flushes follow headers only from the SDK's onEstablished callback.
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      return readOutput(response, offset);
    };
    const input = async (input_id: string, command: string) => {
      const response = await post('input', { terminal_id, input_id, data_base64: Buffer.from(command + '\n').toString('base64') });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ accepted: true, input_id });
    };

    const stream = await follow(0, first);
    await input('first', "sentinel=original; printf allowed > allowed.txt && printf '%s%s\\n' 'product-follow-' 'first'");
    const firstOffset = await stream.waitFor('product-follow-first');
    await input('second', "printf denied > denied/blocked; printf '%s%s\\n' 'product-follow-' 'second'");
    const secondOffset = await stream.waitFor('product-follow-second');
    expect(secondOffset).toBeGreaterThan(firstOffset);
    expect(fs.readFileSync(path.join(workspace, 'allowed.txt'), 'utf8')).toBe('allowed');
    expect(fs.existsSync(path.join(denied, 'blocked'))).toBe(false);

    first.abort();
    await expect(stream.reader.closed).rejects.toMatchObject({ name: 'AbortError' });
    expect((await post('close', { terminal_id }, undefined, 'other-user')).status).toBe(404);
    expect(await (await list()).json()).toMatchObject({ terminals: [{ terminal_id, state: 'running' }] });
    expect(runtimeRow.get(terminal_id)).toEqual(identity);
    const secondStream = await follow(secondOffset, resumed);
    await input('third', "printf '%s%s\\n' 'product-follow-' \"$sentinel\"");
    await secondStream.waitFor('product-follow-original');

    const closed = await post('close', { terminal_id });
    expect(closed.status).toBe(200);
    expect(await closed.json()).toEqual({ terminal_id, state: 'closed' });
    let end = await secondStream.next();
    while (end?.event === 'output') end = await secondStream.next();
    expect(end).toMatchObject({ event: 'end', state: 'closed' });
    expect(await secondStream.next()).toBeUndefined();
    expect(runtimeRow.get(terminal_id)).toEqual({ ...identity as object, state: 'closed' });
    expect(await (await list()).json()).toEqual({ terminals: [] });

    // Restart the Local executor with persisted tabs. Closing one directly and restoring
    // the directory must both retire old shells without disturbing the new one.
    const openShell = async () => {
      const response = await post('open', { ...open, ...sandbox });
      expect(response.status).toBe(200);
      return (await response.json()).terminal_id;
    };
    const stale = await openShell();
    const restored = await openShell();
    await closeLocalTerminalRuntime();
    const fresh = await openShell();
    expect(await (await post('close', { terminal_id: stale })).json()).toEqual({ terminal_id: stale, state: 'lost' });
    expect(await (await list()).json()).toMatchObject({ terminals: [{ terminal_id: fresh, state: 'running' }] });
    expect(runtimeRow.get(restored)).toMatchObject({ state: 'lost' });
    expect((await post('close', { terminal_id: fresh })).status).toBe(200);
  } finally {
    first.abort();
    resumed.abort();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    try { await closeLocalTerminalRuntime(); }
    finally {
      fixture.db.close();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});
