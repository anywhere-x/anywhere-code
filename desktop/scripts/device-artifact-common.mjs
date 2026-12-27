import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEVICE_PROTOCOL_VERSION } from '@anywhere-x/device-protocol';

/**
 * What every Device artifact reader shares, whatever executor an archive carries: file digests, the
 * Device protocol identity, and reading the protocol contracts a build declares. None of it knows
 * which archive, platform or runtime it is asked about, so it names none.
 *
 * Two rules the readers depend on:
 *   - a protocol identity is two whole numbers: the HTTP protocol version and the private stdio frame
 *     version. Every package states both, from the contracts package to each native platform package,
 *     and two artifacts that disagree on either are not the same protocol. Nothing is identified by a
 *     hash of the contract documents: a contract that changes raises its version (DV-26), so the version
 *     alone says which contract it is;
 *   - a missing field is a refusal, never a skip. An optional-field comparison could silently pass a
 *     contract that simply stopped declaring something.
 *
 * The contracts package's own manifest states one thing more, the number of operations the protocol
 * declares. That is the contracts package checking itself, not part of the identity two packages
 * compare, so it is read and checked here and left out of what the readers return.
 */

const manifestSizeLimit = 8192;
const contractSizeLimit = 1024 * 1024;

/** Where an installed `@anywhere-x/device-protocol` package keeps its published contracts. */
export const protocolContractsPath = 'node_modules/@anywhere-x/device-protocol/contracts';
export const protocolManifestPath = `${protocolContractsPath}/manifest.json`;

export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyFileSha256(file, expected) {
  if (await sha256(file) !== expected) throw new Error(`SHA-256 校验失败：${file}`);
}

const identityFields = ['protocol_version', 'local_ipc_version'];

function describe(identity) {
  return identityFields.map((field) => `${field}=${identity?.[field]}`).join(' ');
}

/** Whether a value is a whole number of 1 or more, as every part of a protocol identity must be. */
function isCount(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

export function assertSameProtocol(actual, expected, message) {
  const missing = [...identityFields.filter((field) => !isCount(actual?.[field])).map((field) => `实际缺 ${field}`),
    ...identityFields.filter((field) => !isCount(expected?.[field])).map((field) => `预期缺 ${field}`)];
  if (missing.length) throw new Error(`${message}（协议身份不完整：${missing.join('，')}；实际 ${describe(actual)}，预期 ${describe(expected)}）`);
  const differs = identityFields.filter((field) => actual[field] !== expected[field]);
  if (differs.length) {
    throw new Error(`${message}（协议不一致：${differs.map((field) => `${field} 实际 ${actual[field]} 预期 ${expected[field]}`).join('，')}）`);
  }
}

/**
 * The local pairing an App that ships the Device must satisfy: the HTTP pair *and* the private stdio
 * frame. Both are parts of the one identity above, so the local pairing is the same check; it stays a
 * separate name because it states the requirement — an App that ships the Device pairs on both.
 */
export function assertSameLocalPairing(actual, expected, message) {
  assertSameProtocol(actual, expected, message);
}

async function readProtocolJson(file, limit) {
  const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!stat?.isFile() || !stat.size || stat.size > limit) {
    throw new Error(`设备协议 JSON 缺失或不是大小有效的普通文件：${file}`);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await fs.readFile(file));
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Object expected');
    return value;
  } catch (error) {
    throw new Error(`无效的设备协议 JSON：${file}`, { cause: error });
  }
}

/**
 * The protocol identity a manifest states. A native platform package states it under
 * `device_protocol`, beside the digests of its executables; the contracts package states it at the top
 * level. Either way both versions must be there and both must be whole numbers.
 */
export function protocolIdentityOf(manifest) {
  const stated = manifest?.device_protocol ?? manifest;
  // A digest field is what an older build wrote instead of these versions. A manifest that still carries one
  // was made before pairing was by version, so it is refused rather than read as if it were current — the
  // same rule the packer and the engine apply.
  const digests = ['contract_digest', 'local_frame_digest'].filter((field) => Object.hasOwn(stated ?? {}, field));
  if (digests.length) throw new Error(`协议清单仍带有 ${digests.join('、')}：配对按版本，清单不写摘要`);
  const identity = { protocol_version: stated?.protocol_version, local_ipc_version: stated?.local_ipc_version };
  const missing = identityFields.filter((field) => !isCount(identity[field]));
  if (missing.length) throw new Error(`协议清单缺少有效的 ${missing.join('、')}`);
  return identity;
}

/**
 * Read the protocol identity a directory of contracts declares, and cross-check it against what the
 * schema documents themselves say. The version is read from the documents rather than restated here,
 * so a contract that quietly changed its version is caught by the reader, not trusted by it.
 */
export async function readDeviceProtocolContracts(directory, identityDirectory = directory) {
  const manifest = await readProtocolJson(path.join(directory, 'manifest.json'), manifestSizeLimit);
  const identity = protocolIdentityOf(manifest);
  // Only the contracts package's own manifest counts the operations; when it does, the count must be real.
  if (Object.hasOwn(manifest, 'operation_count') && !isCount(manifest.operation_count)) {
    throw new Error(`设备协议 manifest 的 operation_count 无效：${directory}`);
  }
  // The schema documents are the authority the manifest summarizes; each states its own version.
  const operations = await readProtocolJson(path.join(directory, 'device-operations.schema.json'), contractSizeLimit);
  const declared = operations.$defs?.identity_handshake?.properties?.protocol_version?.const;
  if (declared !== identity.protocol_version) {
    throw new Error(`设备协议契约声明的协议版本（${declared}）与 manifest（${identity.protocol_version}）不一致：${directory}`);
  }
  const frame = await readLocalFrameSchema(directory);
  if (frame !== undefined && (frame.ipcVersion !== identity.local_ipc_version || frame.protocolVersion !== identity.protocol_version)) {
    throw new Error(`设备帧契约声明的版本（协议 ${frame.protocolVersion}，IPC ${frame.ipcVersion}）与 manifest（协议 ${identity.protocol_version}，IPC ${identity.local_ipc_version}）不一致：${directory}`);
  }
  return identity;
}

const localFrameSchemaName = 'device-local-frame.schema.json';

/** The frame schema's own statement of the two pairing versions, or undefined when the file is absent. */
async function readLocalFrameSchema(directory) {
  const file = path.join(directory, localFrameSchemaName);
  const present = await fs.lstat(file).catch((error) => { if (error.code === 'ENOENT') return undefined; throw error; });
  // An HTTP-only deployment ships no frame schema; that is not an error for this reader.
  if (!present) return undefined;
  const document = await readProtocolJson(file, contractSizeLimit);
  const binding = document['x-local-binding'];
  if (!isCount(binding?.ipc_version) || !isCount(binding?.protocol_version)) {
    throw new Error(`设备帧契约缺少有效的 x-local-binding 版本：${directory}`);
  }
  return { ipcVersion: binding.ipc_version, protocolVersion: binding.protocol_version };
}

export async function readPublishedDeviceProtocol(directory) {
  return readDeviceProtocolContracts(directory);
}

/**
 * The `@anywhere-x/<name>` platform package a release must carry for a platform that is not the build
 * host's: fetched from the registry exactly as the backend's lockfile pins it, and refused unless the
 * bytes match the lockfile's integrity. npm will not install such a package on this host (its os/cpu
 * do not match), so the packager takes it from the registry instead of from node_modules; a build
 * host reaches the registry for every other dependency and reaches it for this one too.
 *
 * Returns the directory the tarball was unpacked into, under `into`, which the caller owns and removes.
 */
export async function fetchLockedPlatformPackage({ product, name, into, fetch: fetchImpl = fetch, pause = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  const lock = JSON.parse(await fs.readFile(path.join(product, 'backend', 'package-lock.json'), 'utf8'));
  const entry = lock.packages?.[`node_modules/${name}`];
  if (!entry?.resolved || !entry.integrity?.startsWith('sha512-')) {
    throw new Error(`${name} 在 backend/package-lock.json 里没有带完整性摘要的锁定条目；请先在 backend 下 npm install @anywhere-x/device 以更新锁文件。`);
  }
  // A build host reaches the registry over a long distance, and the same URL answers at once and then times
  // out twice in a row. A connection that fails or a server that answers 5xx is tried again, with a pause
  // that grows; a 404 is the lockfile naming something the registry does not have, and is not retried.
  const attempts = 5;
  let response;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await fetchImpl(entry.resolved, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
    } catch (error) {
      if (attempt === attempts) throw new Error(`${name}: 下载 ${entry.resolved} 失败（连续 ${attempt} 次）：${error.cause?.code ?? error.message}。`);
      await pause(500 * 2 ** (attempt - 1));
      continue;
    }
    if (response.ok || response.status < 500 || attempt === attempts) break;
    await pause(500 * 2 ** (attempt - 1));
  }
  if (!response.ok) throw new Error(`${name}: 下载 ${entry.resolved} 失败（HTTP ${response.status}）。`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (integrity !== entry.integrity) {
    throw new Error(`${name}: 下载的内容与锁文件不一致（${integrity.slice(0, 24)}… ≠ ${entry.integrity.slice(0, 24)}…）。锁文件指向的 tarball 已被替换或被篡改，拒绝使用。`);
  }
  await fs.mkdir(into, { recursive: true });
  const tarball = path.join(into, `${name.replace('/', '-').replace('@', '')}-${entry.version}.tgz`);
  await fs.writeFile(tarball, bytes);
  const unpacked = path.join(into, 'package');
  execFileSync('tar', ['-xzf', tarball, '-C', into], { stdio: 'ignore' });
  return { directory: unpacked, version: entry.version, integrity };
}
