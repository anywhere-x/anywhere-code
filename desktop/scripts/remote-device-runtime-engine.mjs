import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertSameLocalPairing, protocolContractsPath, protocolIdentityOf, readPublishedDeviceProtocol,
  sha256, verifyFileSha256,
} from './device-artifact-common.mjs';
import { DEVICE_PROTOCOL_VERSION } from '@anywhere-x/device-protocol';

/**
 * The protocol identity everywhere in this module is the shared module's: `{ protocol_version,
 * local_ipc_version }`, two whole numbers, named as every manifest names them. A contract that changes
 * raises its version (DV-26), so the version alone says which contract it is; no hash of the contract
 * documents identifies anything.
 */

const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const digestPattern = /^[a-f0-9]{64}$/;
const engineEntryPackage = '@anywhere-x/engine';
const deviceEntryPackage = '@anywhere-x/device';

/**
 * One npm platform package as a release consumes it: the package must be named for exactly this
 * `platform`/`arch` (its own `os`/`cpu` say so), its manifest must describe the same target, and the
 * executable it names must hash to the digest in that manifest. Resolved from the backend's install tree
 * by its own name, so npm hoisting or nesting it never matters.
 */
async function platformProgram(require, { entryPackage, entry, role, platform, arch }) {
  const name = `${entryPackage}-${platform}-${arch}`;
  let manifestPath;
  let packageJson;
  try {
    manifestPath = require.resolve(`${name}/manifest.json`);
    packageJson = path.join(path.dirname(require.resolve(`${name}/package.json`)), 'package.json');
  } catch (cause) {
    throw new Error(`未安装平台包 ${name}。请在产品仓库安装 backend 依赖后再打包。`, { cause });
  }
  const pkg = await readJson(packageJson);
  if (pkg?.name !== name || JSON.stringify(pkg.os) !== JSON.stringify([platform]) || JSON.stringify(pkg.cpu) !== JSON.stringify([arch])) {
    throw new Error(`${name} 的包声明与目标 ${platform}/${arch} 不符`);
  }
  const manifest = await readJson(manifestPath);
  if (manifest?.schema_version !== 1 || manifest.platform !== platform || manifest.arch !== arch) {
    throw new Error(`${name} 的清单与目标 ${platform}/${arch} 不符`);
  }
  const declared = manifest[role];
  const relative = `bin/${entry}`;
  if (declared?.path !== relative || typeof declared?.version !== 'string' || !digestPattern.test(declared?.sha256 ?? '')) {
    throw new Error(`${name} 的清单缺少有效的 ${relative} 路径、版本或 sha256`);
  }
  const directory = path.dirname(manifestPath);
  const file = path.join(directory, relative);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${name} 的可执行文件必须是普通文件：${file}`);
  const sha256 = createHash('sha256').update(await fs.readFile(file)).digest('hex');
  if (sha256 !== declared.sha256) throw new Error(`${name} 中的可执行文件与清单 sha256 不一致：${file}`);
  if (platform !== 'win32') await fs.access(file, fs.constants.X_OK);
  return { file, sha256, version: declared.version, packageName: name, directory, manifest };
}

/**
 * Where a release takes its Rust programs from: the npm platform packages installed under the backend's
 * `node_modules`. The backend declares the two entry packages, and each of them installs the one platform
 * package that matches this operating system and CPU. Nothing is built here and no source tree is read.
 *
 * The Engine is resolved through `@anywhere-x/engine`'s own resolver as well, which is the resolution the
 * desktop app and the backend perform at run time, so a release ships exactly what development runs. Only
 * the host's own platform can be packaged: the platform packages of another os/cpu are not installed here.
 */
export async function readEngineSource(product, { platform = process.platform, arch = process.arch } = {}) {
  if (platform !== process.platform || arch !== process.arch) {
    throw new Error(`不支持交叉打包：当前宿主是 ${process.platform}/${process.arch}，没有安装 ${platform}/${arch} 的平台包。`);
  }
  const require = createRequire(path.join(product, 'backend', 'package.json'));
  const suffix = platform === 'win32' ? '.exe' : '';
  const options = { platform, arch };
  const [engine, device] = await Promise.all([
    platformProgram(require, { ...options, entryPackage: engineEntryPackage, entry: `anywhere-engine${suffix}`, role: 'engine' }),
    platformProgram(require, { ...options, entryPackage: deviceEntryPackage, entry: `anywhere-device${suffix}`, role: 'device' }),
  ]);
  // Cross-check the Engine against the entry package's run-time resolver: same file, and that resolver
  // independently refuses a manifest of another platform or an executable off its digest.
  const { engineExecutable } = await loadEntryResolver(require, engineEntryPackage);
  const resolved = await engineExecutable({ platform, arch });
  if (path.resolve(resolved) !== path.resolve(engine.file)) {
    throw new Error(`${engineEntryPackage} 解析到的可执行文件与平台包不一致：${resolved} ≠ ${engine.file}`);
  }
  // The Device's own manifest states the protocol it speaks, both versions. The shared reader refuses a
  // missing or non-integer one, so the identity is whole or this throws. An App that ships this Device
  // starts a local `local-ipc` child, so the private frame pairing is required here, at packaging, not
  // discovered later.
  let protocol;
  try { protocol = protocolIdentityOf(device.manifest); }
  // Name the package and what its manifest lacks in the one message a release prints.
  catch (cause) { throw new Error(`${device.packageName} 的清单没有声明完整的设备协议身份（${cause.message}）`, { cause }); }
  // This Device is the one this release ships, so it must speak the protocol this build declares. The
  // version comes from the published protocol package, never restated here.
  if (protocol.protocol_version !== DEVICE_PROTOCOL_VERSION) {
    throw new Error(`${device.packageName} 声明的 Device 协议版本 v${protocol.protocol_version} 与本构建的 v${DEVICE_PROTOCOL_VERSION} 不一致`);
  }
  return {
    platform, arch,
    engine: { file: engine.file, sha256: engine.sha256, version: engine.version },
    device: { file: device.file, sha256: device.sha256, version: device.version },
    protocol,
  };
}

/** The manifest a release writes beside the two staged executables inside the App (`engine/manifest.json`). */
export function releaseEngineManifest({ platform, arch, engine, device, protocol }) {
  return {
    schema_version: 1, platform, arch,
    engine: { path: `bin/${engineEntry}`, version: engine.version, sha256: engine.sha256 },
    device: { path: `bin/${deviceEntry}`, version: device.version, sha256: device.sha256 },
    device_protocol: { protocol_version: protocol.protocol_version, local_ipc_version: protocol.local_ipc_version },
  };
}

const engineEntry = `anywhere-engine${process.platform === 'win32' ? '.exe' : ''}`;
const deviceEntry = `anywhere-device${process.platform === 'win32' ? '.exe' : ''}`;

async function loadEntryResolver(require, name) {
  try {
    return await import(pathToFileURL(require.resolve(name)).href);
  } catch (cause) {
    throw new Error(`无法加载 ${name}。请在产品仓库安装 backend 依赖后再打包。`, { cause });
  }
}

export const nativeEngineManifestName = 'manifest.json';
const nativeKinds = ['engine', 'device'];
const macCpuType = { arm64: 0x0100000c, x64: 0x01000007 };
const elfMachine = { arm64: 183, x64: 62 };
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** Whether a value is a whole number of 1 or more, as each version of a protocol identity must be. */
function wholeVersion(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

async function resolveArtifactFile(directory, relative, binaryName) {
  const parts = typeof relative === 'string' ? relative.split('/') : [];
  if (parts.at(-1) !== binaryName || parts.some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))) {
    throw new Error(`Rust 产物 manifest 路径无效：${binaryName}`);
  }
  let file = await fs.realpath(directory);
  for (const [index, part] of parts.entries()) {
    file = path.join(file, part);
    const stat = await fs.lstat(file);
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`Rust 产物路径只能包含普通目录和文件：${file}`);
    }
  }
  return file;
}

/**
 * Validate a v1 native manifest and the actual bytes it names, without executing the binaries. This is the
 * reader for what an App or a Device package CARRIES (`<app>/engine/manifest.json`, the archive inside a
 * rust-device-runtime package): every path, the file kinds and every SHA-256 are checked against the manifest.
 * `kinds` defaults to engine and device, which is what the App installs; a package that carries only the
 * Device passes ['device'] and the same guards apply to that subset.
 */
export async function readNativeEngineArtifacts(manifestPath, { platform, arch, kinds = nativeKinds, requireLocalPairing = false } = {}) {
  const stat = await fs.lstat(manifestPath);
  if (!stat.isFile() || !stat.size || stat.size > 8192) throw new Error(`Rust 产物 manifest 必须是大小有效的普通文件：${manifestPath}`);
  const manifest = await readJson(manifestPath);
  if (manifest?.schema_version !== 1 || manifest.platform !== platform || manifest.arch !== arch) {
    throw new Error(`Rust 产物 manifest 需要 schema_version 1 和目标 ${platform}/${arch}：${manifestPath}`);
  }
  // The protocol is identified by its two versions, never by a hash of the contract documents. The
  // protocol version must always be a whole number of 1 or more, and a missing one is a refusal, never a
  // skip. Only the two versions are read: should an older archive still carry a digest field, it takes no
  // part in the identity and decides nothing.
  const stated = manifest.device_protocol;
  if (!wholeVersion(stated?.protocol_version)) {
    throw new Error(`Rust 产物 manifest 缺少有效的 Device 协议版本：${manifestPath}`);
  }
  // An App that ships this Device starts a local `local-ipc` child, so the manifest must also state
  // the private frame's own version. This is required here, at the packaging step, not discovered later by
  // the bundle self-test: a missing field is refused rather than quietly compared as undefined.
  if (requireLocalPairing && !wholeVersion(stated?.local_ipc_version)) {
    throw new Error(`Rust 产物 manifest 缺少有效的本机 IPC 版本：${manifestPath}`);
  }
  // The identity is whatever whole versions the manifest states, and nothing else. Should it carry a frame
  // version that is not a whole number, that is refused here too rather than handed on as a value.
  if (stated?.local_ipc_version !== undefined && !wholeVersion(stated.local_ipc_version)) {
    throw new Error(`Rust 产物 manifest 的本机 IPC 版本无效：${manifestPath}`);
  }
  const expectedProtocol = { protocol_version: stated.protocol_version,
    ...(stated.local_ipc_version === undefined ? {} : { local_ipc_version: stated.local_ipc_version }) };
  const files = {};
  for (const kind of kinds) {
    const entry = manifest[kind];
    if (typeof entry?.version !== 'string' || !versionPattern.test(entry.version) || typeof entry.sha256 !== 'string' || !digestPattern.test(entry.sha256)) {
      throw new Error(`Rust 产物 manifest 缺少 ${kind} 的有效 version / sha256：${manifestPath}`);
    }
    const name = `anywhere-${kind}${platform === 'win32' ? '.exe' : ''}`;
    files[kind] = await resolveArtifactFile(path.dirname(manifestPath), entry.path, name);
    await verifyFileSha256(files[kind], entry.sha256);
  }
  return { manifest, files, expectedProtocol };
}

async function assertMacExecutable(file, arch) {
  await fs.access(file, fs.constants.X_OK);
  const fd = await fs.open(file, 'r');
  try {
    const header = Buffer.alloc(32);
    const { bytesRead } = await fd.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || header.readUInt32LE(0) !== 0xfeedfacf
      || header.readUInt32LE(4) !== macCpuType[arch] || header.readUInt32LE(12) !== 2) {
      throw new Error(`Rust 产物必须是 ${arch} Mach-O 可执行文件：${file}`);
    }
    const count = header.readUInt32LE(16);
    const size = header.readUInt32LE(20);
    if (!count || size > (1 << 20) || count > size / 8) throw new Error(`Rust 产物 Mach-O 加载命令无效：${file}`);
    const commands = Buffer.alloc(size);
    if ((await fd.read(commands, 0, size, header.length)).bytesRead !== size) throw new Error(`Rust 产物 Mach-O 加载命令缺失：${file}`);
    let offset = 0;
    let macOS = false;
    for (let i = 0; i < count; i++) {
      if (offset + 8 > size) throw new Error(`Rust 产物 Mach-O 加载命令无效：${file}`);
      const command = commands.readUInt32LE(offset);
      const commandSize = commands.readUInt32LE(offset + 4);
      if (commandSize < 8 || offset + commandSize > size) throw new Error(`Rust 产物 Mach-O 加载命令无效：${file}`);
      if (command === 0x32 && commandSize >= 24) macOS ||= commands.readUInt32LE(offset + 8) === 1; // LC_BUILD_VERSION, PLATFORM_MACOS
      if (command === 0x24 && commandSize >= 16) macOS = true; // LC_VERSION_MIN_MACOSX
      offset += commandSize;
    }
    if (offset !== size || !macOS) throw new Error(`Rust 产物必须以 macOS 为目标平台：${file}`);
  } finally {
    await fd.close();
  }
}

/** Mirror the engine producer's ELF check: arm64/x64 executable or PIE, entry point inside executable file data. */
async function assertElfExecutable(file, arch) {
  await fs.access(file, fs.constants.X_OK);
  const { size } = await fs.stat(file);
  const fd = await fs.open(file, 'r');
  const read = async (length, position) => {
    const bytes = Buffer.alloc(length);
    if ((await fd.read(bytes, 0, length, position)).bytesRead !== length) throw new Error(`Rust 产物 ELF 头截断：${file}`);
    return bytes;
  };
  try {
    const header = await read(64, 0);
    // EI_CLASS=2 (64-bit), EI_DATA=1 (little endian), EI_VERSION=1, OSABI System V or GNU.
    const executable = header.subarray(0, 4).equals(ELF_MAGIC) && header[4] === 2 && header[5] === 1 && header[6] === 1
      && [0, 3].includes(header[7]) && [2, 3].includes(header.readUInt16LE(16)) // ET_EXEC or ET_DYN for PIE
      && header.readUInt16LE(18) === elfMachine[arch] && header.readUInt32LE(20) === 1 // e_version
      && header.readUInt16LE(52) === 64 && header.readBigUInt64LE(24) > 0n; // e_ehsize, non-zero e_entry
    if (!executable) throw new Error(`Rust 产物必须是 ${arch} Linux ELF 可执行文件：${file}`);
    const segments = header.readBigUInt64LE(32);
    const count = header.readUInt16LE(56);
    if (header.readUInt16LE(54) !== 56 || count === 0 || segments < 64n || segments + BigInt(count * 56) > BigInt(size)) {
      throw new Error(`Rust 产物 ELF 程序头表无效：${file}`);
    }
    const entry = header.readBigUInt64LE(24);
    for (let i = 0; i < count; i++) {
      const program = await read(56, Number(segments) + i * 56);
      if (program.readUInt32LE(0) !== 1 || !(program.readUInt32LE(4) & 1)) continue; // PT_LOAD with PF_X
      const fileOffset = program.readBigUInt64LE(8);
      const address = program.readBigUInt64LE(16);
      const fileSize = program.readBigUInt64LE(32);
      if (entry >= address && entry - address < fileSize && fileOffset + fileSize <= BigInt(size)) return;
    }
    throw new Error(`Rust 产物 ELF 入口点不在可执行文件数据内：${file}`);
  } finally {
    await fd.close();
  }
}

const nativeFormats = {
  darwin: { arches: macCpuType, assert: assertMacExecutable, label: 'macOS' },
  linux: { arches: elfMachine, assert: assertElfExecutable, label: 'Linux' },
};

/**
 * Validate a staged native manifest and its actual bytes for its declared target without executing the binaries.
 * This is the platform-neutral entry: the v1 manifest declares `platform` and `arch`, every path and SHA-256 is
 * checked by readNativeEngineArtifacts, and then the manifest's own platform selects the binary-format assertion.
 * The expected target must be passed in so a manifest cannot simply declare whatever platform it happens to be.
 */
export async function validateNativeEngineArtifacts(manifestPath, { platform, arch, kinds = nativeKinds } = {}) {
  const format = Object.hasOwn(nativeFormats, platform) ? nativeFormats[platform] : undefined;
  if (!format || !Object.hasOwn(format.arches, arch)) throw new Error(`不支持的 Rust 产物目标：${platform}/${arch}`);
  const result = await readNativeEngineArtifacts(manifestPath, { platform, arch, kinds });
  await Promise.all(kinds.map(kind => format.assert(result.files[kind], arch)));
  return result;
}

/**
 * The Mac App entry: this Device starts a local `local-ipc` child, so the local frame pairing is a
 * hard requirement here. Remote archives keep calling `validateNativeEngineArtifacts` without it.
 */
export async function validateMacNativeArtifacts(manifestPath, arch, { requireLocalPairing = true } = {}) {
  if (!Object.hasOwn(macCpuType, arch)) throw new Error(`不支持的 macOS 目标架构：${arch}`);
  const result = await readNativeEngineArtifacts(manifestPath, { platform: 'darwin', arch, requireLocalPairing });
  await Promise.all(Object.values(result.files).map(file => assertMacExecutable(file, arch)));
  return result;
}

/**
 * Sign only staged binary copies. The installed manifest hashes the signed bytes.
 *
 * `source` is the validated pair a release starts from: `{ manifest, files }` as returned by
 * readNativeEngineArtifacts over the release manifest (see releaseEngineManifest), whose files are the
 * platform packages' executables. Each copy is re-hashed against its declared digest before it is signed, and
 * the written manifest is read back by validateMacNativeArtifacts afterwards.
 */
export async function stageMacNativeArtifacts(source, app, sign) {
  const directory = path.join(app, 'engine');
  await fs.mkdir(directory);
  try {
    await fs.mkdir(path.join(directory, 'bin'));
    const manifest = structuredClone(source.manifest);
    for (const kind of nativeKinds) {
      const relative = `bin/anywhere-${kind}`;
      const file = path.join(directory, relative);
      const origin = { file: source.files[kind], sha256: manifest[kind].sha256 };
      await fs.copyFile(origin.file, file, fs.constants.COPYFILE_EXCL);
      await verifyFileSha256(file, origin.sha256);
      await sign(file);
      manifest[kind] = { ...manifest[kind], path: relative, sha256: await sha256(file) };
    }
    const manifestPath = path.join(directory, nativeEngineManifestName);
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    return await validateMacNativeArtifacts(manifestPath, manifest.arch);
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function readPackagedEngineProtocol(app, artifactProtocol) {
  try {
    for (const root of [path.join(app, 'backend'), app]) {
      const contracts = path.join(root, protocolContractsPath);
      assertSameLocalPairing(await readPublishedDeviceProtocol(contracts), artifactProtocol,
        `已发布的 SDK 与内置引擎的设备协议不一致（${contracts}）`);
    }
    return artifactProtocol;
  } catch (error) {
    throw new Error(`${error.message}\n随包的 @anywhere-x/engine-sdk 与内置 Engine、Device 不是同一次发布，请把 backend 与平台包升级到同一版本后重新打包。`, { cause: error });
  }
}
