import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { verifyCachedElectronZip } from '../scripts/electron-cache.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-electron-cache-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // A complete empty ZIP archive (end-of-central-directory record), read from disk by the helper.
  const bytes = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');
  const cached = path.join(root, 'electron-v44.4.4-darwin-x64.zip');
  const target = path.join(root, 'staged.zip');
  await fs.writeFile(cached, bytes);
  return { cached, target, expected: createHash('sha256').update(bytes).digest('hex') };
}

test('reads an unpinned cached zip without claiming verification', async t => {
  const { cached, expected } = await fixture(t);
  assert.deepEqual(await verifyCachedElectronZip(cached, undefined), { actual: expected, verified: false });
});

test('verifies a matching SHA-256 against the bytes currently in the cache', async t => {
  const { cached, expected } = await fixture(t);
  assert.deepEqual(await verifyCachedElectronZip(cached, expected), { actual: expected, verified: true });
  const changed = Buffer.concat([await fs.readFile(cached), Buffer.from('changed cache')]);
  await fs.writeFile(cached, changed);
  const changedDigest = createHash('sha256').update(changed).digest('hex');
  assert.deepEqual(await verifyCachedElectronZip(cached, changedDigest), { actual: changedDigest, verified: true });
});

test('normalizes uppercase and mixed-case SHA-256 values', async t => {
  const { cached, expected } = await fixture(t);
  for (const digest of [expected.toUpperCase(), expected.slice(0, 32).toUpperCase() + expected.slice(32)]) {
    assert.deepEqual(await verifyCachedElectronZip(cached, digest), { actual: expected, verified: true });
  }
});

test('rejects a mismatching digest before a consumer can copy the cached zip', async t => {
  const { cached, target, expected } = await fixture(t);
  const mismatch = (expected[0] === '0' ? '1' : '0') + expected.slice(1);
  await assert.rejects(async () => {
    await verifyCachedElectronZip(cached, mismatch);
    await fs.copyFile(cached, target);
  }, { name: 'Error', message: '缓存的 Electron 分发 SHA-256 校验失败' });
  await assert.rejects(fs.access(target), { code: 'ENOENT' });
});

test('rejects explicitly supplied invalid digests with a fixed error before copying', async t => {
  const { cached, target, expected } = await fixture(t);
  for (const digest of ['', expected.slice(1), expected + '0', 'g'.repeat(64), ' ' + expected, expected + '\n', expected.slice(1) + '\n']) {
    await assert.rejects(async () => {
      await verifyCachedElectronZip(cached, digest);
      await fs.copyFile(cached, target);
    }, { name: 'Error', message: 'Electron SHA-256 摘要必须是 64 位十六进制' });
    await assert.rejects(fs.access(target), { code: 'ENOENT' });
  }
});
