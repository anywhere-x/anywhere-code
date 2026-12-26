import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { protocolContractsPath, readPublishedDeviceProtocol } from '../scripts/device-artifact-common.mjs';
import { archiveName as rustArchiveName, manifestName as rustManifestName, resourceDirectory as rustResourceDirectory,
  readStagedRustDeviceArtifact, stageRustDeviceArtifact } from '../scripts/rust-device-runtime-artifact.mjs';

// Exercise real Electron assembly with the resource layout used by package-mac.mjs.
// This on-demand test uses the supplied Rust package and an existing Electron archive.
const product = path.resolve(import.meta.dirname, '../..');

async function assemble(t, { rustSource }) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rust-pack-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { createRequire } = await import('node:module');
  const require = createRequire(path.join(product, 'desktop/package.json'));
  const { packager } = await import(require.resolve('@electron/packager'));
  // The protocol this build declares is the one the installed device-protocol package publishes.
  const protocol = await readPublishedDeviceProtocol(path.join(product, 'backend', protocolContractsPath));
  const appDir = path.join(directory, 'app');
  await fs.mkdir(appDir);
  await fs.writeFile(path.join(appDir, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0', main: 'main.js' }));
  await fs.writeFile(path.join(appDir, 'main.js'), '');
  const stagedRust = rustSource ? await stageRustDeviceArtifact(rustSource, directory, { expectedProtocol: protocol }) : undefined;
  const electronZipDir = process.env.ANYWHERE_ELECTRON_ZIP_DIR;
  assert.ok(electronZipDir && path.isAbsolute(electronZipDir), 'set ANYWHERE_ELECTRON_ZIP_DIR to a local Electron ZIP directory');
  const electronVersion = require('electron/package.json').version;
  await fs.access(path.join(electronZipDir, `electron-v${electronVersion}-darwin-${process.arch}.zip`));
  const [packed] = await packager({ dir: appDir, out: path.join(directory, 'packed'), name: 'Anywhere', platform: 'darwin', arch: process.arch,
    electronVersion, electronZipDir,
    asar: false, prune: false, overwrite: false,
    extraResource: stagedRust ? [path.join(directory, rustResourceDirectory)] : [] });
  const resources = path.join(packed, 'Anywhere.app/Contents/Resources');
  const entries = (await fs.readdir(resources)).filter(name => name !== 'app' && name !== 'default_app.asar');
  return { entries: entries.sort(), stagedRust, resources, protocol,
    rustListing: entries.includes(rustResourceDirectory) ? (await fs.readdir(path.join(resources, rustResourceDirectory))).sort() : null };
}

test('the Rust package is the only extra Device resource in the assembled App', { timeout: 300000 }, async t => {
  const source = process.env.ANYWHERE_DEVICE_LINUX_STAGING;
  assert.ok(source && path.isAbsolute(source),
    'set ANYWHERE_DEVICE_LINUX_STAGING to a verified rust-device-runtime package directory to run the real-packager assembly check');
  const without = await assemble(t, {});
  const withRust = await assemble(t, { rustSource: source });

  assert.ok(!without.entries.includes('remote-device-runtime'), 'the preview omits the retired archive');
  assert.ok(!without.entries.includes(rustResourceDirectory), 'the preview can omit the Rust resource');
  assert.ok(!withRust.entries.includes('remote-device-runtime'), 'the assembled App omits the retired archive');
  assert.ok(withRust.entries.includes(rustResourceDirectory), 'naming the Rust package adds its resource');
  assert.deepEqual(withRust.rustListing, [rustArchiveName, rustManifestName].sort(), 'the Rust resource is exactly its two files');
  // The one and only difference between the two resource sets is the added Rust directory.
  assert.deepEqual(without.entries, withRust.entries.filter(name => name !== rustResourceDirectory));
  // Provenance: the staged copy is the caller's package, not something rebuilt here.
  const stagedManifest = JSON.parse(await fs.readFile(path.join(source, rustManifestName), 'utf8'));
  assert.equal(withRust.stagedRust.digest, stagedManifest.sha256);
  assert.equal(withRust.stagedRust.deviceSha256, stagedManifest.deviceSha256);
});

test('the FINAL App resources carry the source package and refuse a tampered, wrong-protocol or missing one', { timeout: 300000 }, async t => {
  const source = process.env.ANYWHERE_DEVICE_LINUX_STAGING;
  assert.ok(source && path.isAbsolute(source),
    'set ANYWHERE_DEVICE_LINUX_STAGING to a verified rust-device-runtime package directory to run the final-resource check');
  const { resources, protocol, stagedRust } = await assemble(t, { rustSource: source });

  // The final resource is the source package: same archive digest, executable SHA-256 and protocol.
  const final = await readStagedRustDeviceArtifact(resources, { verify: true, expectedProtocol: protocol });
  assert.equal(final.digest, stagedRust.digest);
  assert.equal(final.deviceSha256, stagedRust.deviceSha256);
  assert.deepEqual(final.protocol, stagedRust.protocol);

  // Not merely readable: one changed byte in the shipped archive is refused.
  const archive = path.join(resources, rustResourceDirectory, rustArchiveName);
  const original = await fs.readFile(archive);
  await fs.appendFile(archive, Buffer.from([0]));
  await assert.rejects(readStagedRustDeviceArtifact(resources, { verify: true, expectedProtocol: protocol }),
    { code: 'SSH_DEVICE_ARTIFACT_UNAVAILABLE' });
  await fs.writeFile(archive, original);

  // The shipped bytes against another protocol are INCOMPATIBLE, whichever version differs, and a resource the
  // packager dropped is caught.
  for (const other of [{ ...protocol, protocol_version: protocol.protocol_version + 1 }, { ...protocol, local_ipc_version: protocol.local_ipc_version + 1 }]) {
    await assert.rejects(readStagedRustDeviceArtifact(resources, { verify: true, expectedProtocol: other }),
      { code: 'SSH_DEVICE_ARTIFACT_INCOMPATIBLE' });
  }
  await fs.rm(path.join(resources, rustResourceDirectory), { recursive: true, force: true });
  await assert.rejects(readStagedRustDeviceArtifact(resources, { verify: true, expectedProtocol: protocol }),
    { code: 'SSH_DEVICE_ARTIFACT_UNAVAILABLE' });
});