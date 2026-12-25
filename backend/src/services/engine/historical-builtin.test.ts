import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SCHEMA_SQL } from '../../db/schema';
import { EngineConnectionStore } from '../../db/engine-connections';
import { EngineCredentialVault } from './credential-vault';
import { EngineConnectionDirectory } from './connection-directory';
import { EngineIdentityVerifier, type EngineIdentitySDK } from './identity';
import { initializeBuiltinEngineConnection, ensureBuiltinReferenceForPrincipal } from './builtin-connection';
import express from 'express';
import request from 'supertest';
import { createEngineConnectionsRouter } from '../../routes/engine-connections';
import { createEngineSessionContextMiddleware } from '../../routes/engine-session-context';
const { register } = vi.hoisted(() => ({ register: vi.fn() }));
vi.mock('@anywhere-x/engine-sdk', async original => ({ ...await original<typeof import('@anywhere-x/engine-sdk')>(), registerProduct: register }));
vi.mock('../../config', () => ({ productConfig: { auth: { authEnabled: true } } }));
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); register.mockReset(); });
const principal = { owner_user_id: 'jack', authentication_mode: 'trusted_local_single_user', principal_epoch: '1' } as const;
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'single-builtin-')), db = new Database(':memory:');
  db.pragma('foreign_keys=ON'); db.exec(SCHEMA_SQL);
  cleanup.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const vault = new EngineCredentialVault(db, root), store = new EngineConnectionStore(db, vault);
  const proofs: Array<{ productId: string; privateKeyPem: string }> = [];
  const sdk: EngineIdentitySDK = { version: 'fixture',
    discover: vi.fn(async () => ({ engine_api_version: '1', transport_key_revision: 'new-transport', public_key_pem: 'PUBLIC', algorithm: 'rsa-oaep-sha256+aes-256-gcm' })),
    createIdentityProbe: vi.fn(input => { proofs.push(input); return { token: input.productId, nonce: 'nonce' }; }),
    identity: vi.fn(async input => ({ nonce: input.nonce, product_id: input.product_id, product_auth_version: '7', product_key_version: '11', engine_api_version: '1' })), signProductJwt: () => 'jwt' };
  const directory = new EngineConnectionDirectory(store, vault, new EngineIdentityVerifier(sdk));
  const backend = { vault, store, sdk, directory };
  function add(owner: string, product: string, key: string, scope: 'user' | 'backend_service' = 'user') {
    return store.create({ owner_user_id: owner, name: 'Same name', kind: 'builtin_local', endpoint: 'http://127.0.0.1:19000', product_id: product,
      product_auth_version: '7', product_key_version: '11', engine_api_version: '1', client_sdk_version: 'fixture', endpoint_policy: 'trusted_host_loopback',
      principal_scope: scope, engine_subject: `${owner}-old-subject`, transport_key_revision: 'old-transport', private_key_pem: key });
  }
  function declare(id: string, product: string) { db.prepare('INSERT INTO engine_local_registrations(owner_user_id,connection_id,product_id) VALUES (?,?,?)').run('jack', id, product); }
  return { db, vault, store, sdk, directory, backend, proofs, add, declare };
}
it('allows one builtin per owner including removed rows; another owner may reference the same current product', () => {
  const f = fixture(), primary = f.add('jack', 'current', 'PRIMARY');
  expect(() => f.add('jack', 'other', 'OTHER')).toThrow();
  expect(() => f.add('jack', 'current', 'DUPLICATE')).toThrow();
  f.db.prepare("UPDATE engine_connections SET state='removed' WHERE connection_id=?").run(primary.connection_id);
  expect(() => f.add('jack', 'other', 'OTHER')).toThrow();
  expect(() => f.add('alice', 'current', 'ALICE')).not.toThrow();
});
it('restart validates only the registered current product from connection vault and preserves binding, subject and scope', async () => {
  const f = fixture(), primary = f.add('jack', 'current', 'PRIMARY'); f.declare(primary.connection_id, primary.product_id);
  expect(f.db.prepare('SELECT sealed_json FROM engine_local_registrations').get()).toEqual({ sealed_json: null });
  f.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('history','main','jack','','')").run();
  f.store.bindSession({ product_session_id: 'history', owner_user_id: 'jack', connection_id: primary.connection_id, product_id: primary.product_id, engine_session_id: 'original-engine-session', main_agent_id: 'main', binding_revision: '1' });
  const before = f.store.session('jack', 'history');
  const result = await initializeBuiltinEngineConnection(f.backend as never, { principal, endpoint: 'http://127.0.0.1:19001', initializeNewProfile: false, hasHistoricalData: true });
  expect(result.connection_id).toBe(primary.connection_id);
  expect(f.proofs).toEqual([{ productId: 'current', privateKeyPem: 'PRIMARY' }]);
  const record = f.store.connection('jack', primary.connection_id)!;
  expect(record).toMatchObject({ endpoint: 'http://127.0.0.1:19001', product_id: 'current', principal_scope: 'user', engine_subject: 'jack-old-subject', connection_revision: '2' });
  expect(f.vault.read(record)).toBe('PRIMARY'); expect(f.store.session('jack', 'history')).toEqual(before); expect(register).not.toHaveBeenCalled();
});
it('directory refuses another local product or explicit connection before proof and never creates a second reference', async () => {
  const f = fixture(), primary = f.add('jack', 'current', 'PRIMARY');
  for (const [product, id] of [['other', undefined], ['current', 'other-id']] as const) {
    await expect(f.directory.ensureBuiltin(principal, { name: 'Local', endpoint: 'http://127.0.0.1:19001', product_id: product, private_key_pem: 'OTHER' }, id)).rejects.toMatchObject({ code: 'ENGINE_LOCAL_PRIMARY_UNRESOLVED' });
  }
  expect(f.proofs).toEqual([]); expect(f.store.list('jack')).toHaveLength(1);
  expect(f.vault.read(f.store.connection('jack', primary.connection_id)!)).toBe('PRIMARY');
});
it('duplicate local rows are rejected as offline corruption rather than supported competing products', async () => {
  const f = fixture(), primary = f.add('jack', 'current', 'PRIMARY'); f.declare(primary.connection_id, primary.product_id);
  // Fault injection only in this isolated in-memory fixture; production never drops its index.
  f.db.exec('DROP INDEX idx_engine_connections_builtin'); f.add('jack', 'other', 'OTHER');
  expect(() => f.store.ownedBuiltin('jack')).toThrowError(expect.objectContaining({ code: 'ENGINE_LOCAL_PRIMARY_UNRESOLVED' }));
  await expect(initializeBuiltinEngineConnection(f.backend as never, { principal, endpoint: 'http://127.0.0.1:19001', initializeNewProfile: false, hasHistoricalData: true })).rejects.toMatchObject({ code: 'ENGINE_LOCAL_PRIMARY_UNRESOLVED' });
  expect(register).not.toHaveBeenCalled(); expect(f.proofs).toEqual([]);
});
it('users receive only an owned reference to the current primary; a mismatched existing local product fails closed', () => {
  const f = fixture(), primary = f.add('jack', 'current', 'PRIMARY', 'backend_service'); f.declare(primary.connection_id, primary.product_id);
  const user = { owner_user_id: 'alice', authentication_mode: 'authenticated_user', principal_epoch: '1' } as const;
  const id = ensureBuiltinReferenceForPrincipal(f.backend as never, user, 'jack');
  expect(f.store.list('alice').map(c => c.product_id)).toEqual(['current']);
  expect(ensureBuiltinReferenceForPrincipal(f.backend as never, user, 'jack')).toBe(id);
  expect(f.vault.read(f.store.connection('alice', id!)!)).toBe('PRIMARY');
  f.add('bob', 'other', 'BOB', 'backend_service');
  expect(() => ensureBuiltinReferenceForPrincipal(f.backend as never, { ...user, owner_user_id: 'bob' }, 'jack')).toThrowError(expect.objectContaining({ code: 'ENGINE_LOCAL_PRIMARY_UNRESOLVED' }));
  expect(f.store.list('bob')).toHaveLength(1);
});
it.each(['missing-connection', 'wrong-product', 'missing-registration'])('unknown primary %s fails closed without registering or overwriting current data', async fault => {
  const f = fixture(), primary = f.add('jack', 'current', 'PRIMARY');
  if (fault !== 'missing-registration') f.declare(fault === 'missing-connection' ? 'unknown' : primary.connection_id, fault === 'wrong-product' ? 'other' : primary.product_id);
  await expect(initializeBuiltinEngineConnection(f.backend as never, { principal, endpoint: 'http://127.0.0.1:19001', initializeNewProfile: true, hasHistoricalData: false })).rejects.toMatchObject({ code: 'ENGINE_LOCAL_PRIMARY_UNRESOLVED' });
  expect(f.store.connection('jack', primary.connection_id)?.endpoint).toBe(primary.endpoint); expect(register).not.toHaveBeenCalled(); expect(f.proofs).toEqual([]);
});
it('list returns only connections while sessionless scope retains the exact registered primary', async () => {
  const f = fixture(), primary = f.add('jack', 'current', 'PRIMARY'); f.declare(primary.connection_id, primary.product_id);
  const resolve = vi.fn((_principal: unknown, value: { connection_id: string }) => ({ connection: f.store.connection('jack', value.connection_id), target: { scope: 'new_session' } }));
  const backend = { ...f.backend, resolver: { resolveForNewSession: resolve } };
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { (req as typeof req & { authUserId: string }).authUserId = 'jack'; next(); });
  app.use('/connections', createEngineConnectionsRouter(f.directory));
  app.use('/scope', createEngineSessionContextMiddleware(() => backend as never), (_req, res) => res.json({ ok: true }));
  const listed = await request(app).get('/connections').expect(200);
  expect(Object.keys(listed.body)).toEqual(['connections']); expect(listed.body.connections).toHaveLength(1);
  expect(JSON.stringify(listed.body)).not.toMatch(/PRIVATE|credential_ref|sealed_json|engine_subject/);
  await request(app).get('/scope').expect(200);
  expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ owner_user_id: 'jack' }), expect.objectContaining({ connection_id: primary.connection_id }));
});
it('default devices root and metadata-named paths retain explicit primary initialization', async () => {
  const f = fixture(), primary = f.add('jack', 'current', 'PRIMARY'); f.declare(primary.connection_id, primary.product_id);
  const resolve = vi.fn((_principal: unknown, value: { connection_id: string }) => ({ connection: f.store.connection('jack', value.connection_id), target: { scope: 'new_session' } }));
  const ensure = vi.fn(() => primary.connection_id);
  const backend = { ...f.backend, resolver: { resolveForNewSession: resolve } };
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { (req as typeof req & { authUserId: string }).authUserId = 'jack'; next(); });
  app.use('/api/devices', createEngineSessionContextMiddleware(() => backend as never, ensure), (_req, res) => res.json({ ok: true }));
  for (const suffix of ['', '/metadata', '/catalog-version']) await request(app).get('/api/devices' + suffix).expect(200);
  expect(ensure).toHaveBeenCalledTimes(3); expect(resolve).toHaveBeenCalledTimes(3);
  for (const [capturedPrincipal, selection] of resolve.mock.calls) {
    expect(capturedPrincipal).toMatchObject({ owner_user_id: 'jack' });
    expect(selection).toMatchObject({ connection_id: primary.connection_id });
  }
});

it('rejected current credentials never trigger replacement registration', async () => {
  const f = fixture(), primary = f.add('jack', 'current', 'PRIMARY'); f.declare(primary.connection_id, primary.product_id);
  vi.mocked(f.sdk.identity).mockRejectedValueOnce(new Error('rejected credential'));
  await expect(initializeBuiltinEngineConnection(f.backend as never, { principal, endpoint: 'http://127.0.0.1:19001', initializeNewProfile: false, hasHistoricalData: true })).rejects.toThrow('rejected credential');
  expect(register).not.toHaveBeenCalled();
});
