import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { archiveMembers, archiveName, buildRustDeviceRuntime, devicePath, readRustDeviceArtifact } from '../scripts/rust-device-runtime-artifact.mjs';

// The real artifact, run on demand and NOT part of the default suite: a cross-built release
// anywhere-device for x86_64 glibc 2.28. It is a separate entry on purpose, so the default
// `test:package` stays self-contained while this check still fails, loudly, when its inputs are absent:
// an unverified real artifact must never read as a pass (the same gate ssh-device-rust-materials.test.ts uses).
// The expected protocol is stated by the caller, never taken from the artifact: a package cannot vouch for itself.
const fileDigest = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex');

test('the real cross-built Linux Device builds, re-validates and proves its unpacked bytes', async t => {
  const real = process.env.ANYWHERE_DEVICE_LINUX_STAGING, contract = process.env.ANYWHERE_DEVICE_CONTRACT;
  assert.ok(real && path.isAbsolute(real) && /^[a-f0-9]{64}$/.test(contract ?? ''),
    'set ANYWHERE_DEVICE_LINUX_STAGING (a verified linux/x64 producer directory) and ANYWHERE_DEVICE_CONTRACT (the 64-hex v11 digest this build declares) to run the real-artifact check');
  const expectedProtocol = { protocolVersion: 11, contractDigest: contract };
  const source = await fs.realpath(real);
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rust-device-real-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const out = path.join(directory, 'out');
  const built = await buildRustDeviceRuntime({ source, out, expectedProtocol });
  assert.equal(built.contractDigest, contract, 'the package carries the protocol this build declares, not its own');
  const artifact = await readRustDeviceArtifact(out, { verify: true, expectedProtocol });
  assert.equal(artifact.deviceSha256, built.deviceSha256);
  assert.equal(artifact.deviceSha256, await fileDigest(path.join(source, devicePath)), 'the archive carries the producer\'s exact bytes');
  assert.equal(artifact.digest, await fileDigest(path.join(out, archiveName)), 'the installation identity is the archive digest');
  const listed = spawnSync('tar', ['-tvzf', path.join(out, archiveName)], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.trim().split('\n').length, archiveMembers.length);
  assert.match(listed.stdout.split('\n')[0], /^-rwxr-xr-x /, 'the executable keeps its execute bit inside the archive');
});
