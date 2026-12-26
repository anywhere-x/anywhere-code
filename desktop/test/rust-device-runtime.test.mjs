import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { sha256 } from '../scripts/device-artifact-common.mjs';
import { nativeEngineManifestName } from '../scripts/remote-device-runtime-engine.mjs';
import {
  archiveMembers, archiveName, buildRustDeviceRuntime, devicePath, manifestName, profile, readRustDeviceArtifact, readRustDeviceRuntime,
  readStagedRustDeviceArtifact, resourceDirectory, stageRustDeviceArtifact,
} from '../scripts/rust-device-runtime-artifact.mjs';

// The Rust Device's install package is a SECOND resource beside the Node Runtime archive. These tests
// pin what the installer relies on: the exact members, the archive digest as the installation
// identity, the unpacked executable's bytes, the fixed executable path, and the SAME two error codes
// the installer already maps for the Node archive. Manifest, path, symlink, SHA-256 and ELF-header
// checks are NOT re-tested here: they are the shared native-artifact entry's, covered by
// local-runtime-package.test.mjs, and this module only routes the archive through that entry.
// This file is self-contained (fixture ELF bytes only). The check against a real cross-built Device
// is the separate entry `test:rust-device-runtime-real` (rust-device-runtime.real.test.mjs), which
// needs a genuine artifact and fails on purpose without one.

// The protocol is identified by two versions; nothing is identified by a hash of the contract documents.
// `otherProtocol` is another protocol: another protocol version, the same frame version.
const protocol = { protocol_version: 1, local_ipc_version: 1 };
const otherProtocol = { ...protocol, protocol_version: protocol.protocol_version + 1 };
const unavailable = { code: 'SSH_DEVICE_ARTIFACT_UNAVAILABLE' };
const incompatible = { code: 'SSH_DEVICE_ARTIFACT_INCOMPATIBLE' };

// Same 128-byte ELF64 layout the engine producer's own fixture uses (scripts/stage-native-artifacts.test.mjs).
function elfExecutable({ machine = 62, fileType = 3, osAbi = 0, entry = 0x400078n, flags = 5 } = {}) {
  const bytes = Buffer.alloc(128);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, osAbi]);
  bytes.writeUInt16LE(fileType, 16);
  bytes.writeUInt16LE(machine, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(entry, 24);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(1, 56);
  bytes.writeUInt32LE(1, 64);
  bytes.writeUInt32LE(flags, 68);
  bytes.writeBigUInt64LE(0x400000n, 80);
  bytes.writeBigUInt64LE(0x400000n, 88);
  bytes.writeBigUInt64LE(128n, 96);
  bytes.writeBigUInt64LE(128n, 104);
  bytes.writeBigUInt64LE(4096n, 112);
  return bytes;
}

/** A producer directory in the shape the engine's stage-native-artifacts.mjs / pack-device-platform.mjs write. */
async function producer(t, { bytes = elfExecutable(), declared = protocol, arch = 'x64', machine } = {}) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rust-device-producer-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source');
  await fs.mkdir(path.join(source, 'bin'), { recursive: true });
  const executable = path.join(source, devicePath);
  await fs.writeFile(executable, machine === undefined ? bytes : elfExecutable({ machine }), { mode: 0o755 });
  const manifest = { schema_version: 1, platform: 'linux', arch,
    device: { path: devicePath, version: '0.1.0', sha256: await sha256(executable) },
    device_protocol: { ...declared } };
  await fs.writeFile(path.join(source, nativeEngineManifestName), JSON.stringify(manifest, null, 2) + '\n');
  return { directory, source, out: path.join(directory, 'out'), manifest, executable };
}

async function copyPackage(from, name) {
  const to = path.join(path.dirname(from), name);
  await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false });
  return to;
}

const outerManifest = async directory => JSON.parse(await fs.readFile(path.join(directory, manifestName), 'utf8'));
const writeOuterManifest = (directory, manifest) => fs.writeFile(path.join(directory, manifestName), JSON.stringify(manifest, null, 2) + '\n');
const fileDigest = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex');

test('the Rust Device package is a second resource with two members, and its digest is the installation identity', async t => {
  const f = await producer(t);
  const built = await buildRustDeviceRuntime({ source: f.source, out: f.out, expectedProtocol: protocol });
  assert.equal(built.profile, profile);
  assert.equal(built.devicePath, 'bin/anywhere-device');
  assert.equal(built.deviceSha256, f.manifest.device.sha256, 'the executable is the one the producer verified');
  // The outer manifest file names the versions in camel case, because the product backend reads them so;
  // their values are the producer's, and no digest is written.
  assert.equal(built.protocolVersion, protocol.protocol_version);
  assert.equal(built.localIpcVersion, protocol.local_ipc_version);
  assert.equal(Object.hasOwn(built, 'contractDigest'), false, 'the manifest states no digest');
  assert.equal(Object.hasOwn(built, 'localFrameDigest'), false, 'the manifest states no digest');
  const written = JSON.parse(await fs.readFile(path.join(f.out, manifestName), 'utf8'));
  // Exactly these fields and no others: the product backend's readRustDeviceArtifact reads each of them, and
  // nothing states a digest.
  assert.deepEqual(Object.keys(written).sort(), ['arch', 'archive', 'devicePath', 'deviceSha256', 'deviceVersion',
    'localIpcVersion', 'minimumGlibc', 'platform', 'profile', 'protocolVersion', 'schemaVersion', 'sha256', 'target'].sort());
  // What the backend requires of the manifest it reads, and the compatibility rule it applies to the protocol.
  assert.equal(written.schemaVersion, 1);
  assert.equal(written.profile, 'rust-device');
  for (const field of ['target', 'archive', 'platform', 'arch', 'minimumGlibc', 'devicePath', 'deviceVersion', 'deviceSha256', 'sha256']) {
    assert.notEqual(written[field], undefined, `${field} is required by the product backend`);
  }
  assert.equal(built.minimumGlibc, '2.28');
  assert.deepEqual((await fs.readdir(f.out)).sort(), [archiveName, manifestName].sort(), 'nothing but the pair is published, no .building- left');

  const listed = spawnSync('tar', ['-tzf', path.join(f.out, archiveName)], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.stdout.trimEnd().split(/\r?\n/), archiveMembers, 'exactly the executable and the producer manifest, in that order');
  // No Node Runtime travels with the Rust archive: it would be a second executor in one package.
  assert.equal(await fileDigest(path.join(f.out, archiveName)), built.sha256);

  // The installer-facing handle has the Node archive's RuntimeArtifact shape, so one upload path serves both.
  const artifact = await readRustDeviceArtifact(f.out, { expectedProtocol: protocol });
  assert.equal(artifact.archive, path.join(f.out, archiveName));
  assert.equal(artifact.digest, built.sha256);
  assert.equal(artifact.minimumGlibc, '2.28');
  assert.equal(artifact.devicePath, 'bin/anywhere-device', 'the path is fixed by the package, never read from elsewhere');
});

test('verify unpacks the archive the way the target does and proves the executable bytes', async t => {
  const f = await producer(t);
  const built = await buildRustDeviceRuntime({ source: f.source, out: f.out, expectedProtocol: protocol });
  const artifact = await readRustDeviceArtifact(f.out, { verify: true, expectedProtocol: protocol });
  assert.equal(artifact.deviceSha256, built.deviceSha256);
  assert.equal(artifact.deviceSha256, f.manifest.device.sha256);

  // Repack the same members with a different executable but leave the outer manifest alone: the archive
  // digest no longer matches, so the package is refused before anything is unpacked from it.
  const tampered = await copyPackage(f.out, 'tampered');
  const staging = path.join(path.dirname(tampered), 'repack');
  await fs.mkdir(path.join(staging, 'bin'), { recursive: true });
  await fs.writeFile(path.join(staging, devicePath), elfExecutable({ entry: 0x400079n }), { mode: 0o755 });
  await fs.copyFile(path.join(f.source, nativeEngineManifestName), path.join(staging, nativeEngineManifestName));
  spawnSync('tar', ['-czf', path.join(tampered, archiveName), '-C', staging, ...archiveMembers]);
  await assert.rejects(readRustDeviceArtifact(tampered, { verify: true }), unavailable);

  // Keep a correct archive digest, but describe a different executable in the outer manifest.
  const mislabeled = await copyPackage(f.out, 'mislabeled');
  const manifest = await outerManifest(mislabeled);
  manifest.deviceSha256 = 'd'.repeat(64);
  await writeOuterManifest(mislabeled, manifest);
  await assert.rejects(readRustDeviceArtifact(mislabeled, { verify: true }), unavailable);
});

test('a package is refused, as UNAVAILABLE, when its bytes, members or own manifest disagree', async t => {
  const f = await producer(t);
  await buildRustDeviceRuntime({ source: f.source, out: f.out, expectedProtocol: protocol });

  let d = await copyPackage(f.out, 'appended');
  await fs.appendFile(path.join(d, archiveName), Buffer.from([0]));
  await assert.rejects(readRustDeviceRuntime(d), unavailable);

  d = await copyPackage(f.out, 'extra-member');
  { const extra = path.join(path.dirname(d), 'extra');
    await fs.mkdir(path.join(extra, 'bin'), { recursive: true });
    await fs.copyFile(f.executable, path.join(extra, devicePath));
    await fs.copyFile(path.join(f.source, nativeEngineManifestName), path.join(extra, nativeEngineManifestName));
    await fs.writeFile(path.join(extra, 'bin/node'), 'a second executor must not travel with the Rust archive');
    spawnSync('tar', ['-czf', path.join(d, archiveName), '-C', extra, ...archiveMembers, 'bin/node']);
    const manifest = await outerManifest(d);
    manifest.sha256 = await fileDigest(path.join(d, archiveName));
    await writeOuterManifest(d, manifest); }
  await assert.rejects(readRustDeviceRuntime(d), /archive members must be exactly/);

  d = await copyPackage(f.out, 'node-profile');
  { const manifest = await outerManifest(d); manifest.profile = 'device-runtime'; await writeOuterManifest(d, manifest); }
  await assert.rejects(readRustDeviceRuntime(d), /incompatible Rust Device manifest/);

  d = await copyPackage(f.out, 'relocated');
  { const manifest = await outerManifest(d); manifest.devicePath = 'anywhere-device'; await writeOuterManifest(d, manifest); }
  await assert.rejects(readRustDeviceRuntime(d), /incompatible Rust Device manifest/);

  // An outer manifest must state a whole identity. A version that is missing or not a whole number of 1 or
  // more is refused as malformed, whichever version it is.
  for (const [field, value] of [['protocolVersion', undefined], ['protocolVersion', 0], ['protocolVersion', 1.5],
    ['localIpcVersion', undefined], ['localIpcVersion', 0], ['localIpcVersion', 'x']]) {
    d = await copyPackage(f.out, `not-a-version-${field}-${String(value)}`);
    const manifest = await outerManifest(d);
    if (value === undefined) delete manifest[field]; else manifest[field] = value;
    await writeOuterManifest(d, manifest);
    await assert.rejects(readRustDeviceRuntime(d), /lacks a valid protocol identity/);
  }
  // A digest identifies nothing. An outer manifest that offers only digests is one without its versions.
  d = await copyPackage(f.out, 'digests-only');
  { const manifest = await outerManifest(d);
    delete manifest.protocolVersion; delete manifest.localIpcVersion;
    manifest.contractDigest = 'a'.repeat(64); manifest.localFrameDigest = 'b'.repeat(64);
    await writeOuterManifest(d, manifest); }
  await assert.rejects(readRustDeviceRuntime(d), /lacks a valid protocol identity/);

  // A whole identity, but another one than the executable inside the archive states: the package disagrees
  // with itself, on either version.
  d = await copyPackage(f.out, 'outer-lies-about-protocol-version');
  { const manifest = await outerManifest(d); manifest.protocolVersion = otherProtocol.protocol_version; await writeOuterManifest(d, manifest); }
  await assert.rejects(readRustDeviceRuntime(d), /protocol inside the archive differs from the outer manifest.*protocol_version/);

  d = await copyPackage(f.out, 'outer-lies-about-frame-version');
  { const manifest = await outerManifest(d); manifest.localIpcVersion = otherProtocol.local_ipc_version + 1; await writeOuterManifest(d, manifest); }
  await assert.rejects(readRustDeviceRuntime(d), /protocol inside the archive differs from the outer manifest.*local_ipc_version/);

  d = await copyPackage(f.out, 'symlinked-manifest');
  await fs.rm(path.join(d, manifestName));
  await fs.symlink(path.join(f.out, manifestName), path.join(d, manifestName));
  await assert.rejects(readRustDeviceRuntime(d), unavailable);

  d = await copyPackage(f.out, 'missing-archive');
  await fs.rm(path.join(d, archiveName));
  await assert.rejects(readRustDeviceRuntime(d), unavailable);
});

test('a self-consistent package of another protocol is INCOMPATIBLE only against the protocol this build declares', async t => {
  const f = await producer(t, { declared: otherProtocol });
  // Building it against this build's protocol is refused before anything is published.
  await assert.rejects(buildRustDeviceRuntime({ source: f.source, out: f.out, expectedProtocol: protocol }), /built for another protocol/);
  await assert.rejects(fs.lstat(f.out), { code: 'ENOENT' }, 'a refused build publishes nothing');

  const built = await buildRustDeviceRuntime({ source: f.source, out: f.out, expectedProtocol: otherProtocol });
  assert.equal(built.protocolVersion, otherProtocol.protocol_version);
  assert.equal(built.localIpcVersion, otherProtocol.local_ipc_version);
  await assert.rejects(readRustDeviceArtifact(f.out, { expectedProtocol: protocol }), incompatible);
  // With no protocol declared the package is judged on its own consistency, exactly like the Node entry.
  assert.equal((await readRustDeviceArtifact(f.out)).digest, built.sha256);
  assert.equal((await readRustDeviceArtifact(f.out, { expectedProtocol: otherProtocol })).digest, built.sha256);
});

test('building requires the declared protocol and verifies the source before packing it', async t => {
  const f = await producer(t);
  await assert.rejects(buildRustDeviceRuntime({ source: f.source, out: f.out }), /requires the protocol this build declares/);

  // An arm64 executable behind an x64 manifest is caught by the shared ELF-header check, before any output.
  const arm64 = await producer(t, { machine: 183 });
  await assert.rejects(buildRustDeviceRuntime({ source: arm64.source, out: arm64.out, expectedProtocol: protocol }), /x64 Linux ELF 可执行文件/);
  await assert.rejects(fs.lstat(arm64.out), { code: 'ENOENT' });

  const build = () => buildRustDeviceRuntime({ source: f.source, out: f.out, expectedProtocol: protocol });
  if (process.platform === 'win32') {
    // Windows X_OK has no execute-bit check. Exercise rejection of a directory at the executable path.
    await fs.rename(f.executable, `${f.executable}.original`);
    await fs.mkdir(f.executable);
    await assert.rejects(build(), /普通目录和文件/);
  } else {
    await fs.chmod(f.executable, 0o644);
    await assert.rejects(build(), { code: 'EACCES' });
  }
  await assert.rejects(fs.lstat(f.out), { code: 'ENOENT' }, 'nothing is published from a refused source');
});

test('staging into App resources proves the copied pair and the resource the App actually carries', async t => {
  const f = await producer(t);
  const built = await buildRustDeviceRuntime({ source: f.source, out: f.out, expectedProtocol: protocol });
  const resources = path.join(path.dirname(f.out), 'Contents/Resources');
  const staged = await stageRustDeviceArtifact(f.out, resources, { expectedProtocol: protocol });

  // It is its own directory beside the Node archive, never inside it.
  const destination = path.join(resources, resourceDirectory);
  assert.deepEqual((await fs.readdir(destination)).sort(), [archiveName, manifestName].sort());
  assert.equal(staged.digest, built.sha256);
  assert.equal(staged.deviceSha256, built.deviceSha256);
  assert.equal(staged.devicePath, 'bin/anywhere-device');

  // The copy is byte-identical to the source for both files, and the executable's unpacked bytes still match.
  for (const name of [archiveName, manifestName]) {
    assert.equal(await fileDigest(path.join(destination, name)), await fileDigest(path.join(f.out, name)), `${name} was copied verbatim`);
  }
  const readBack = await readStagedRustDeviceArtifact(resources, { expectedProtocol: protocol });
  assert.deepEqual(readBack, staged, 'what the App carries reads back as what was verified');

  // It is not the macOS host Device package: nothing here is a Mach-O/darwin artifact or an npm package dir.
  assert.equal(await fs.lstat(path.join(destination, 'package.json')).catch(error => error.code), 'ENOENT');
  await assert.rejects(readStagedRustDeviceArtifact(resources, { expectedProtocol: otherProtocol }), incompatible);
});

test('staging refuses an absent, tampered or wrong-protocol source and leaves no resources behind', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rust-stage-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const resources = path.join(base, 'Resources');
  // Missing source directory.
  await assert.rejects(stageRustDeviceArtifact(path.join(base, 'absent'), resources, { expectedProtocol: protocol }), unavailable);
  // Missing protocol: never staged on a guess.
  const f = await producer(t);
  await buildRustDeviceRuntime({ source: f.source, out: f.out, expectedProtocol: protocol });
  await assert.rejects(stageRustDeviceArtifact(f.out, resources), /requires the protocol this build declares/);

  // A tampered archive in the source is refused before it is copied.
  const tampered = await copyPackage(f.out, 'tampered-source');
  await fs.appendFile(path.join(tampered, archiveName), Buffer.from([0]));
  await assert.rejects(stageRustDeviceArtifact(tampered, resources, { expectedProtocol: protocol }), unavailable);
  assert.equal(await fs.lstat(path.join(resources, resourceDirectory)).catch(error => error.code), 'ENOENT');

  // A source of another protocol is refused, and still nothing is left in resources.
  const other = await producer(t, { declared: otherProtocol });
  await buildRustDeviceRuntime({ source: other.source, out: other.out, expectedProtocol: otherProtocol });
  await assert.rejects(stageRustDeviceArtifact(other.out, resources, { expectedProtocol: protocol }), incompatible);
  assert.equal(await fs.lstat(path.join(resources, resourceDirectory)).catch(error => error.code), 'ENOENT');

  // A destination that already exists is not silently replaced, as with the Node archive's staging.
  await stageRustDeviceArtifact(f.out, resources, { expectedProtocol: protocol });
  await assert.rejects(stageRustDeviceArtifact(f.out, resources, { expectedProtocol: protocol }), { code: 'EEXIST' });
  assert.deepEqual((await fs.readdir(path.join(resources, resourceDirectory))).sort(), [archiveName, manifestName].sort());
});
