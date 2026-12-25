'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const test = require('node:test');
const { IDENTITY_FILE, ensureLocalEngineIdentity } = require('../index.cjs');
const execute = promisify(execFile);
const fresh = { initializeNewProfile: true, hasHistoricalData: false };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anywhere-shared-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const target = root => path.join(root, 'engine', IDENTITY_FILE);

test('publishes exactly one complete identity and reuses it even after engine data exists', t => {
  const root = fixture(t), first = ensureLocalEngineIdentity(root, fresh);
  fs.writeFileSync(path.join(root, 'engine', 'engine.db'), 'engine evidence');
  const bytes = fs.readFileSync(target(root));
  const second = ensureLocalEngineIdentity(root, { initializeNewProfile: false, hasHistoricalData: true });
  assert.deepEqual(second, first);
  assert.equal(first.master_key.kid, 'product');
  assert.equal(Buffer.from(first.master_key.key, 'base64').length, 32);
  assert.ok(Object.isFrozen(first)); assert.ok(Object.isFrozen(first.master_key));
  assert.deepEqual(fs.readFileSync(target(root)), bytes);
  assert.deepEqual(fs.readdirSync(path.join(root, 'engine')).sort(), ['engine.db', IDENTITY_FILE]);
  assert.notEqual(ensureLocalEngineIdentity(fixture(t), fresh).master_key.key, first.master_key.key);
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(root, 'engine'), 0o755); fs.chmodSync(target(root), 0o644);
    ensureLocalEngineIdentity(root, fresh);
    assert.equal(fs.statSync(path.join(root, 'engine')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(target(root)).mode & 0o777, 0o600);
  }
});

test('requires explicit new-profile authority and never adopts a historical split-key layout', t => {
  for (const options of [{ initializeNewProfile: false, hasHistoricalData: false }, { initializeNewProfile: true, hasHistoricalData: true }]) {
    const root = fixture(t);
    assert.throws(() => ensureLocalEngineIdentity(root, options), { code: 'ENGINE_LOCAL_IDENTITY_UNRESOLVED' });
    assert.deepEqual(fs.readdirSync(root), []);
  }
  for (const name of ['engine.db', 'secrets.json', 'master-key', 'local-transport-material.json', 'engine.yaml']) {
    const root = fixture(t), directory = path.join(root, 'engine'); fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, name), 'historical evidence');
    assert.throws(() => ensureLocalEngineIdentity(root, fresh), { code: 'ENGINE_LOCAL_IDENTITY_UNRESOLVED' });
    assert.deepEqual(fs.readdirSync(directory), [name]);
    assert.equal(fs.readFileSync(path.join(directory, name), 'utf8'), 'historical evidence');
  }
});

test('malformed or incomplete records are never repaired, replaced, or leaked in diagnostics', t => {
  const root = fixture(t), valid = ensureLocalEngineIdentity(root, fresh);
  for (const content of ['not json', JSON.stringify({ format_version: 1 }), JSON.stringify({ ...valid, master_key: { ...valid.master_key, kid: 'other' } }), JSON.stringify({ ...valid, master_key: { kid: 'product', key: 'secret-sentinel' } }), JSON.stringify({ ...valid, transport_private_key_pem: 'private-sentinel' })]) {
    fs.writeFileSync(target(root), content);
    assert.throws(() => ensureLocalEngineIdentity(root, fresh), error => {
      assert.equal(error.code, 'ENGINE_LOCAL_IDENTITY_UNAVAILABLE');
      assert.doesNotMatch(error.message, /sentinel|BEGIN PRIVATE KEY/);
      return true;
    });
    assert.equal(fs.readFileSync(target(root), 'utf8'), content);
  }
});

test('refuses symlink directories and record paths without touching the linked profile', t => {
  const outside = fixture(t), linked = fixture(t);
  fs.mkdirSync(path.join(outside, 'engine'));
  fs.writeFileSync(path.join(outside, 'engine', 'evidence'), 'do not change');
  fs.symlinkSync(path.join(outside, 'engine'), path.join(linked, 'engine'), process.platform==='win32'?'junction':'dir');
  assert.throws(() => ensureLocalEngineIdentity(linked, fresh), { code: 'ENGINE_LOCAL_IDENTITY_UNAVAILABLE' });
  const root = fixture(t); fs.mkdirSync(path.join(root, 'engine'));
  fs.symlinkSync(process.platform==='win32'?path.join(outside,'engine'):path.join(outside,'engine','evidence'), target(root), process.platform==='win32'?'junction':'file');
  assert.throws(() => ensureLocalEngineIdentity(root, fresh), { code: 'ENGINE_LOCAL_IDENTITY_UNAVAILABLE' });
  assert.equal(fs.readFileSync(path.join(outside, 'engine', 'evidence'), 'utf8'), 'do not change');
  assert.deepEqual(fs.readdirSync(path.join(outside, 'engine')), ['evidence']);
});

test('failed publication cleans only its temporary record and cannot expose a partial identity', t => {
  const root = fixture(t), original = fs.linkSync;
  fs.linkSync = () => { throw new Error('publication fixture'); };
  try { assert.throws(() => ensureLocalEngineIdentity(root, fresh), { code: 'ENGINE_LOCAL_IDENTITY_UNAVAILABLE' }); }
  finally { fs.linkSync = original; }
  assert.deepEqual(fs.readdirSync(path.join(root, 'engine')), []);
  assert.equal(ensureLocalEngineIdentity(root, fresh).master_key.kid, 'product');
});

test('competing fresh hosts converge on the atomic winner for both transport and sealing material', async t => {
  const root = fixture(t), owner = path.resolve(__dirname, '../index.cjs');
  const code = `const {ensureLocalEngineIdentity}=require(process.argv[1]);const identity=ensureLocalEngineIdentity(process.argv[2],{initializeNewProfile:true,hasHistoricalData:false});console.log(require('node:crypto').createHash('sha256').update(JSON.stringify(identity)).digest('hex'));`;
  const results = await Promise.all(Array.from({ length: 4 }, () => execute(process.execPath, ['-e', code, owner, root], { timeout: 15000 })));
  const expected = createHash('sha256').update(JSON.stringify(ensureLocalEngineIdentity(root, fresh))).digest('hex');
  for (const result of results) assert.equal(result.stdout.trim(), expected);
  assert.deepEqual(fs.readdirSync(path.join(root, 'engine')), [IDENTITY_FILE]);
});


test('a file reparse declaration is refused before any target handle can be opened',t=>{
  const root=fixture(t);ensureLocalEngineIdentity(root,fresh);
  const file=target(root),lstat=fs.lstatSync,open=fs.openSync;let opens=0;
  try{
    fs.lstatSync=function(name,...args){const facts=lstat(name,...args);if(name!==file)return facts;const declared=Object.create(facts);declared.isSymbolicLink=()=>true;return declared;};
    fs.openSync=function(name,...args){if(name===file)opens++;return open(name,...args);};
    assert.throws(()=>ensureLocalEngineIdentity(root,fresh),error=>error.code==='ENGINE_LOCAL_IDENTITY_UNAVAILABLE');
    assert.equal(opens,0);
  }finally{fs.lstatSync=lstat;fs.openSync=open;}
});
