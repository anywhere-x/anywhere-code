import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertSameProtocol, protocolIdentityOf, sha256, verifyFileSha256 } from './device-artifact-common.mjs';
import { nativeEngineManifestName, validateNativeEngineArtifacts } from './remote-device-runtime-engine.mjs';

/**
 * The Rust Device executor's own install package for a Linux SSH target.
 *
 * It is its own resource with its own archive, never a member of another executor's package: a package
 * that carries native executables is a different artifact from one that refuses them, and the installer
 * addresses a package by the SHA-256 of its whole archive. Two executors in one archive would satisfy
 * neither. This module therefore depends on nothing that belongs to another runtime's archive: what it
 * shares with other Device artifacts (file digests, the protocol identity) comes from
 * `device-artifact-common.mjs`, and the executable's own checks come from the native-artifact entry.
 *
 * What this module reuses rather than repeats:
 *   - `validateNativeEngineArtifacts` for the manifest, path, symlink, SHA-256 and real ELF-header
 *     checks of the executable (the same entry the macOS packaging uses, with `kinds: ['device']`);
 *   - `assertSameProtocol` / `verifyFileSha256` for the protocol identity (its two versions) and digests;
 *   - `protocolIdentityOf` for the identity the executable's own manifest states.
 *
 * The protocol identity in memory is the shared module's everywhere: `{ protocol_version, local_ipc_version }`,
 * two whole numbers. The ONE place another spelling appears is the outer manifest FILE of this package, which
 * names them `protocolVersion` / `localIpcVersion` because the product backend reads that file under those
 * names. `outerIdentity` below is the only translation between the two, in either direction.
 * What it adds is only what is specific to a Rust archive: the outer manifest, the exact archive
 * members, the archive digest, and re-verifying the unpacked bytes.
 */

const run = promisify(execFile);

export const target = 'linux-x64-glibc';
export const resourceDirectory = 'rust-device-runtime';
export const archiveName = `${target}.tar.gz`;
export const manifestName = `${target}.json`;
export const profile = 'rust-device';
export const schemaVersion = 1;
export const minimumGlibc = '2.28';
export const platform = 'linux';
export const arch = 'x64';
/** Fixed by the package: the installer resolves the executable only from the verified install root. */
export const devicePath = 'bin/anywhere-device';
/** The only paths an archive may carry: the executable and the producer's own manifest. */
export const archiveMembers = Object.freeze([devicePath, nativeEngineManifestName]);
export const archiveSizeLimit = 256 * 1024 * 1024;
const manifestSizeLimit = 8192;
const tarOptions = { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
const digestPattern = /^[a-f0-9]{64}$/;
// The same version grammar the shared native-artifact entry accepts, including `+build` metadata, so a
// version it let through can never be re-judged here as malformed.
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function unavailable(directory, cause) {
  return Object.assign(new Error(`Rust Device Runtime is missing or invalid (${directory}): ${cause.message}`, { cause }),
    { code: 'SSH_DEVICE_ARTIFACT_UNAVAILABLE' });
}

function incompatible(message, cause) {
  return Object.assign(new Error(message, { cause }), { code: 'SSH_DEVICE_ARTIFACT_INCOMPATIBLE' });
}

function assertManifestShape(manifest, manifestFile) {
  if (manifest?.schemaVersion !== schemaVersion || manifest.profile !== profile || manifest.target !== target
    || manifest.platform !== platform || manifest.arch !== arch || manifest.archive !== archiveName
    || manifest.devicePath !== devicePath || manifest.minimumGlibc !== minimumGlibc
    || typeof manifest.deviceVersion !== 'string' || !versionPattern.test(manifest.deviceVersion)
    || !digestPattern.test(manifest.deviceSha256 ?? '') || !digestPattern.test(manifest.sha256 ?? '')) {
    throw new Error(`incompatible Rust Device manifest: ${manifestFile}`);
  }
}

/**
 * The protocol identity the outer manifest FILE of this package states. That file names the two versions in
 * camel case (`protocolVersion`, `localIpcVersion`), because the product backend reads it under those names;
 * this is the shared, snake-case identity built from them. A version that is missing or not a whole number
 * of 1 or more is a refusal: the comparison would otherwise read an absent field as a value.
 */
function outerIdentity(manifest, manifestFile) {
  if (!Number.isSafeInteger(manifest?.protocolVersion) || manifest.protocolVersion < 1
    || !Number.isSafeInteger(manifest?.localIpcVersion) || manifest.localIpcVersion < 1) {
    throw new Error(`the manifest lacks a valid protocol identity: ${manifestFile}`);
  }
  return { protocol_version: manifest.protocolVersion, local_ipc_version: manifest.localIpcVersion };
}

/** List the archive's members and refuse anything that is not exactly an ordinary file. */
async function listArchive(archive) {
  const options = { ...tarOptions, timeout: 30_000 };
  const { stdout } = await run('tar', ['-tzf', archive], options);
  const details = await run('tar', ['-tvzf', archive], options);
  const rows = details.stdout.replaceAll('\r\n', '\n').trimEnd().split('\n');
  const names = stdout.replaceAll('\r\n', '\n').trimEnd().split('\n');
  if (rows.length !== names.length || rows.some(row => !/^-/.test(row))) {
    throw new Error('the Rust Device archive may contain ordinary files only');
  }
  return names.map(name => name.replace(/^\.\//, '').replace(/\/$/, '')).filter(name => name && name !== '.').sort();
}

/**
 * Unpack the given members into a fresh private directory and hand the directory to `inspect`.
 * The directory is removed afterwards whatever `inspect` returns or throws.
 */
async function inUnpacked(archive, members, inspect) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-rust-device-'));
  try {
    if (members.length) await run('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', archive, '-C', directory, '--', ...members], tarOptions);
    else await run('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', archive, '-C', directory], tarOptions);
    return await inspect(directory);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

/**
 * Read and verify a Rust Device package directory without unpacking the whole archive: manifest
 * shape, archive digest, exact members, and the executable's manifest / SHA-256 / ELF header / protocol
 * through the shared native-artifact entry.
 *
 * Errors carry the codes the installer maps for a Device package, so one error boundary serves every
 * package:
 *   SSH_DEVICE_ARTIFACT_UNAVAILABLE   missing, malformed, or bytes that do not match their own manifest
 *   SSH_DEVICE_ARTIFACT_INCOMPATIBLE  well-formed, but its protocol is not the one this build declares
 */
export async function readRustDeviceRuntime(directory, { expectedProtocol } = {}) {
  let manifest;
  // The identity the outer manifest states, read inside the try block and compared after it.
  let protocol;
  try {
    const manifestFile = path.join(directory, manifestName);
    const archive = path.join(directory, archiveName);
    for (const [file, limit] of [[manifestFile, manifestSizeLimit], [archive, archiveSizeLimit]]) {
      const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (!stat?.isFile() || !stat.size || stat.size > limit) throw new Error(`missing or not a regular file of a valid size: ${file}`);
    }
    manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
    assertManifestShape(manifest, manifestFile);
    // Both versions must be whole numbers of 1 or more; a missing one is a refusal, never a skip. Which
    // protocol this build declares is not restated here: the caller states it as `expectedProtocol`.
    protocol = outerIdentity(manifest, manifestFile);
    // Nothing is unpacked from the archive until it has hashed to what its own manifest says.
    await verifyFileSha256(archive, manifest.sha256);
    if (JSON.stringify(await listArchive(archive)) !== JSON.stringify([...archiveMembers].sort())) {
      throw new Error(`archive members must be exactly ${archiveMembers.join(', ')}`);
    }
    await inUnpacked(archive, archiveMembers, async unpacked => {
      // The shared entry: manifest, path, symlink, SHA-256, then the real linux/x64 ELF header.
      const native = await validateNativeEngineArtifacts(path.join(unpacked, nativeEngineManifestName), { platform, arch, kinds: ['device'] });
      const inner = native.manifest;
      if (inner.device.sha256 !== manifest.deviceSha256 || inner.device.version !== manifest.deviceVersion || inner.device.path !== devicePath) {
        throw new Error('the executable inside the archive is not the one the outer manifest describes');
      }
      // The executable's own manifest is a native manifest, so the shared reader knows its shape.
      assertSameProtocol(protocolIdentityOf(inner.device_protocol), protocol, 'the protocol inside the archive differs from the outer manifest');
    });
  } catch (error) {
    throw unavailable(directory, error);
  }
  if (expectedProtocol) {
    try { assertSameProtocol(protocol, expectedProtocol, 'the Rust Device Runtime does not match the engine shipped with this build'); }
    catch (error) { throw incompatible(error.message, error); }
  }
  return manifest;
}

/**
 * The installer-facing handle: a `{ archive, digest, minimumGlibc }` shape the archive-upload path
 * reads without a second protocol, plus what a caller needs to locate and start the executor. `digest`
 * is the SHA-256 of the whole archive, which is the installation identity on the target.
 *
 * With `verify`, the archive is unpacked whole, the way the target does it, and the executable's bytes
 * are hashed against the manifest: the unpacked-SHA proof.
 */
export async function readRustDeviceArtifact(directory, { verify = false, expectedProtocol } = {}) {
  const manifest = await readRustDeviceRuntime(directory, { expectedProtocol });
  if (verify) {
    try {
      await inUnpacked(path.join(directory, archiveName), [], async unpacked => verifyFileSha256(path.join(unpacked, devicePath), manifest.deviceSha256));
    } catch (error) { throw unavailable(directory, error); }
  }
  return { archive: path.join(directory, archiveName), digest: manifest.sha256, minimumGlibc: manifest.minimumGlibc,
    devicePath, deviceSha256: manifest.deviceSha256, deviceVersion: manifest.deviceVersion, profile,
    protocol: outerIdentity(manifest, path.join(directory, manifestName)) };
}

/**
 * Publish the Rust Device package into the App resources as its own directory. It is an independent
 * target for Linux and is not the macOS host's own Device npm package.
 *
 * The source is verified first through `readRustDeviceArtifact` (the same entry the installer reader
 * mirrors), the two files are copied exclusively, and then the DESTINATION is read back by the same
 * entry: the copy and the bytes that will actually ship in the App are proven, not assumed. A failure
 * removes the destination, so a partially written resource never reaches packaging.
 */
export async function stageRustDeviceArtifact(source, resources, { expectedProtocol } = {}) {
  if (!expectedProtocol) throw new Error('staging the Rust Device Runtime requires the protocol this build declares');
  // Verify the input and the copy against the same protocol, and hash the unpacked executable too.
  await readRustDeviceArtifact(source, { verify: true, expectedProtocol });
  const destination = path.join(resources, resourceDirectory);
  await fs.mkdir(resources, { recursive: true });
  await fs.mkdir(destination);
  try {
    await fs.copyFile(path.join(source, archiveName), path.join(destination, archiveName), fs.constants.COPYFILE_EXCL);
    await fs.copyFile(path.join(source, manifestName), path.join(destination, manifestName), fs.constants.COPYFILE_EXCL);
    // Read the resources directory back: this is what packaging will pick up.
    return await readRustDeviceArtifact(destination, { verify: true, expectedProtocol });
  } catch (error) {
    await fs.rm(destination, { recursive: true, force: true });
    throw error;
  }
}

/** Read the Rust Device package that a staged App resources directory actually carries. */
export async function readStagedRustDeviceArtifact(resources, { verify = true, expectedProtocol } = {}) {
  return readRustDeviceArtifact(path.join(resources, resourceDirectory), { verify, expectedProtocol });
}

/**
 * Publish the package from an already verified source holding `bin/anywhere-device` and the producer's
 * v1 `manifest.json`: the engine packer's platform-package directory, or its staging directory. The
 * source is verified first and never trusted by name. The pair is built in a sibling `.building-`
 * directory, verified there, and moved into place by rename, so a partial pair is never visible and a
 * failed build leaves whatever was published before untouched.
 */
export async function buildRustDeviceRuntime({ source, out, expectedProtocol }) {
  if (!expectedProtocol) throw new Error('building the Rust Device Runtime requires the protocol this build declares');
  const producer = path.join(source, nativeEngineManifestName);
  // The same shared entry verifies the source: manifest, path, symlink, SHA-256 and the real ELF header.
  // The Linux Device an SSH target runs is never started as a local `local-ipc` child of this App, but
  // its package is paired with the engine this build ships on the whole identity, so both versions are
  // required of the producer's manifest here.
  const native = await validateNativeEngineArtifacts(producer, { platform, arch, kinds: ['device'], requireLocalPairing: true });
  const inner = native.manifest;
  if (inner.device.path !== devicePath) throw new Error(`the Rust Device must be at ${devicePath}: ${source}`);
  // The executable's execute permission, regular-file kind and real ELF header were all just checked by
  // the shared entry; they are not checked a second time here.
  assertSameProtocol(native.expectedProtocol, expectedProtocol, 'the Rust Device was built for another protocol than this build declares');

  const payload = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-rust-device-payload-'));
  let publish;
  let createdOut = false;
  try {
    await fs.mkdir(path.join(payload, 'bin'), { mode: 0o755 });
    // The entry sets one fixed mode so the archive does not depend on how the producer's checkout stored the file.
    await fs.copyFile(native.files.device, path.join(payload, devicePath));
    await fs.chmod(path.join(payload, devicePath), 0o755);
    // The producer's manifest travels verbatim, so the executable keeps its provenance inside the archive.
    await fs.copyFile(producer, path.join(payload, nativeEngineManifestName));
    // Build in a private sibling of `out`, so a refused build never creates or dirties `out` itself.
    const parent = path.dirname(path.resolve(out));
    await fs.mkdir(parent, { recursive: true });
    publish = await fs.mkdtemp(path.join(parent, '.rust-device-building-'));
    const archive = path.join(publish, archiveName);
    // Members are passed in a fixed order, so the listing never depends on directory order. The
    // archive's identity is its SHA-256; only the options both bsdtar (macOS) and GNU tar (Linux)
    // accept are used, so no host-specific tar flavour is required.
    await run('tar', ['-czf', archive, '-C', payload, '--', ...archiveMembers], tarOptions);
    const manifest = {
      schemaVersion, profile, target, platform, arch, archive: archiveName, sha256: await sha256(archive),
      minimumGlibc, devicePath, deviceVersion: inner.device.version, deviceSha256: inner.device.sha256,
      // The two versions, in the spelling the product backend reads this file under (see `outerIdentity`).
      protocolVersion: native.expectedProtocol.protocol_version, localIpcVersion: native.expectedProtocol.local_ipc_version,
    };
    await fs.writeFile(path.join(publish, manifestName), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    await readRustDeviceRuntime(publish, { expectedProtocol });
    // `out` appears only once the pair is proven; a failed build leaves no empty directory behind.
    createdOut = await fs.mkdir(out, { recursive: true }).then(() => true);
    await fs.rename(archive, path.join(out, archiveName));
    await fs.rename(path.join(publish, manifestName), path.join(out, manifestName));
    return manifest;
  } catch (error) {
    // Only remove an `out` this invocation created and that stayed empty.
    if (createdOut) await fs.rmdir(out).catch(() => {});
    throw error;
  } finally {
    if (publish) await fs.rm(publish, { recursive: true, force: true });
    await fs.rm(payload, { recursive: true, force: true });
  }
}
