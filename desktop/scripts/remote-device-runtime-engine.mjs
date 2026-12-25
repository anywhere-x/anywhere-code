import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertSameLocalPairing, protocolContractsPath, readDeviceProtocolContracts, readPublishedDeviceProtocol,
  sha256, verifyFileSha256,
} from './device-artifact-common.mjs';

const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));

/** Rust assets always come from the sibling checkout, never from a JS package. */
export async function declaredEngineRoot(product) {
  const backend = await readJson(path.join(product, 'backend/package.json'));
  const version = backend.dependencies?.['@anywhere-x/sdk-runtime'];
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('桌面打包需要后端声明 @anywhere-x/sdk-runtime 的确切版本');
  }
  const directory = path.resolve(product, '../anywhere-harness');
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error(`冻结输入禁止符号链接：${directory}`);
  return fs.realpath(directory);
}

export async function readWindowsEngineGate(engine) {
  const config = await readJson(path.join(engine, 'semantic/config.json'));
  const gate = await readJson(path.join(engine, '.harness/results.json'));
  const harness = pathToFileURL(path.join(engine, '.agents/skills/develop-harness/scripts/lib.mjs'));
  const { verificationInputDigest } = await import(harness.href);
  // The full suite receipt covers the verification input, not just the global-impact files.
  const inputDigest = verificationInputDigest(engine, config);
  const passed = gate.outcome === 'pass' && gate.platform === 'win32' && gate.arch === 'x64'
    && gate.scope === 'rust-and-node' && gate.digest === inputDigest && gate.end_digest === inputDigest;
  return { inputDigest, gate, passed };
}

export function readSourceEngineProtocol(engine) {
  return readDeviceProtocolContracts(path.join(engine, 'semantic/specs/04-device/contracts'),
    path.join(engine, 'semantic/specs/05-sdk/contracts'));
}

export const nativeEngineManifestName = 'manifest.json';
const nativeKinds = ['engine', 'device'];
const macCpuType = { arm64: 0x0100000c, x64: 0x01000007 };
const elfMachine = { arm64: 183, x64: 62 };
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const digestPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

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
 * Validate the build-owned v1 manifest and its actual bytes without executing the binaries.
 * `kinds` defaults to both engine and device, which is what the Mac App installs. A platform package
 * carries only the Device, so its consumer passes ['device'] and the same guards apply to that subset.
 */
export async function readNativeEngineArtifacts(manifestPath, { platform, arch, kinds = nativeKinds, requireLocalPairing = false } = {}) {
  const stat = await fs.lstat(manifestPath);
  if (!stat.isFile() || !stat.size || stat.size > 8192) throw new Error(`Rust 产物 manifest 必须是大小有效的普通文件：${manifestPath}`);
  const manifest = await readJson(manifestPath);
  if (manifest?.schema_version !== 1 || manifest.platform !== platform || manifest.arch !== arch) {
    throw new Error(`Rust 产物 manifest 需要 schema_version 1 和目标 ${platform}/${arch}：${manifestPath}`);
  }
  const { protocol_version: protocolVersion, contract_digest: contractDigest } = manifest.device_protocol ?? {};
  if (protocolVersion !== 11 || typeof contractDigest !== 'string' || !digestPattern.test(contractDigest)) {
    throw new Error(`Rust 产物 manifest 缺少 Device v11 协议摘要：${manifestPath}`);
  }
  // An App that ships this Device starts a local `local-ipc` child, so the manifest must also state
  // the private frame identity. This is required here, at the packaging step, not discovered later by
  // the bundle self-test: a missing field is refused rather than quietly compared as undefined.
  const { local_ipc_version: localIpcVersion, local_frame_digest: localFrameDigest } = manifest.device_protocol ?? {};
  if (requireLocalPairing) {
    if (!Number.isSafeInteger(localIpcVersion) || localIpcVersion < 1) throw new Error(`Rust 产物 manifest 缺少本机 IPC 版本：${manifestPath}`);
    if (typeof localFrameDigest !== 'string' || !digestPattern.test(localFrameDigest)) throw new Error(`Rust 产物 manifest 缺少本机 IPC 帧摘要：${manifestPath}`);
  }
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
  return { manifest, files, expectedProtocol: {
    protocolVersion, contractDigest,
    ...(localIpcVersion === undefined && localFrameDigest === undefined ? {}
      : { localIpcVersion, localFrameDigest }),
  } };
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
 * `device` optionally supplies the Device from a verified platform package instead of the staging
 * manifest ({ file, sha256 } as returned by verifyInstalledDevicePackage). The Engine still comes from
 * the staging manifest. The caller must already have proven both are the same build; this function
 * re-hashes the copied Device against the supplied digest before signing, exactly as it does for the
 * staging-sourced Device, so the signing and post-signature hash path is unchanged for both sources.
 */
export async function stageMacNativeArtifacts(source, app, sign, { device } = {}) {
  const directory = path.join(app, 'engine');
  await fs.mkdir(directory);
  try {
    await fs.mkdir(path.join(directory, 'bin'));
    const manifest = structuredClone(source.manifest);
    for (const kind of nativeKinds) {
      const relative = `bin/anywhere-${kind}`;
      const file = path.join(directory, relative);
      // The Device may come from the platform package; the Engine always comes from the staging manifest.
      const origin = kind === 'device' && device ? device : { file: source.files[kind], sha256: manifest[kind].sha256 };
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
    throw new Error(`${error.message}\n请从同一引擎源码重建 SDK 和原生 Engine、Device。`, { cause: error });
  }
}
