import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * What every Device artifact reader shares, whatever executor an archive carries: file digests, the
 * Device protocol identity, and reading the protocol contracts a build declares. None of it knows
 * which archive, platform or runtime it is asked about, so it names none.
 *
 * Two rules the readers depend on:
 *   - a protocol identity is the pair { protocolVersion, contractDigest }; two artifacts that disagree
 *     on either field are not the same protocol, whatever their version strings say;
 *   - a missing field is a refusal, never a skip. An optional-field comparison could silently pass a
 *     contract that simply stopped declaring something.
 */

const manifestSizeLimit = 8192;
const contractSizeLimit = 1024 * 1024;
const contractNames = {
  authorization: 'device-authorization.schema.json',
  operations: 'device-operations.schema.json',
  identity: 'deployment-identity.schema.json',
};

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

export function assertSameProtocol(actual, expected, message) {
  if (actual.protocolVersion !== expected.protocolVersion || actual.contractDigest !== expected.contractDigest) {
    throw new Error(`${message}（实际 v${actual.protocolVersion} ${actual.contractDigest}，预期 v${expected.protocolVersion} ${expected.contractDigest}）`);
  }
}

/**
 * The local pairing an App that ships the Device must satisfy: the HTTP pair *and* the private
 * stdio frame. Every field is required on both sides — a missing field is a refusal, never a skip,
 * so an optional-field comparison can never silently weaken the local requirement. Remote archives
 * use `assertSameProtocol` instead: they never start a local Device process.
 */
export function assertSameLocalPairing(actual, expected, message) {
  const fields = ['protocolVersion', 'contractDigest', 'localIpcVersion', 'localFrameDigest'];
  const missing = [...fields.filter((field) => actual?.[field] === undefined).map((field) => `实际缺 ${field}`),
    ...fields.filter((field) => expected?.[field] === undefined).map((field) => `预期缺 ${field}`)];
  if (missing.length) throw new Error(`${message}（本机 IPC 配对字段不完整：${missing.join('，')}）`);
  const differs = fields.filter((field) => actual[field] !== expected[field]);
  if (differs.length) {
    throw new Error(`${message}（本机 IPC 配对不一致：${differs.map((field) => `${field} 实际 ${actual[field]} 预期 ${expected[field]}`).join('，')}）`);
  }
}

function hasProtocolMetadata(protocolVersion, contractDigest) {
  return protocolVersion === 11 && typeof contractDigest === 'string' && /^[a-f0-9]{64}$/.test(contractDigest);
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

// Canonical JSON over parsed data: ECMAScript scalars, array order, and UTF-16 key order.
function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => `${canonicalJson(key)}:${canonicalJson(value[key])}`).join(',') + '}';
  }
  if ((typeof value === 'number' && !Number.isFinite(value)) || (typeof value === 'string' && !value.isWellFormed())) {
    throw new Error('设备协议 JSON 包含无法规范化的值');
  }
  return JSON.stringify(value);
}

export async function readDeviceProtocolContracts(directory, identityDirectory = directory) {
  const documents = Object.fromEntries(await Promise.all(Object.entries(contractNames).map(async ([name, file]) => [
    name, await readProtocolJson(path.join(name === 'identity' ? identityDirectory : directory, file), contractSizeLimit),
  ])));
  const protocolVersion = documents.operations.$defs?.identity_handshake?.properties?.protocol_version?.const;
  if (protocolVersion !== 11) throw new Error(`设备协议契约缺少有效的 v11 版本：${directory}`);
  // The private stdio frame is a separate projection: its version is the schema's own pairing switch
  // and its digest is the schema document's canonical hash. Both are read here so a caller that needs
  // the local pairing (an App that ships the Device) compares what the frame contract actually says,
  // not a literal restated in JS. A directory without the frame schema (an older remote archive) is
  // left alone: this function stays usable for the HTTP-only deployment.
  const local = await readLocalFrameSchema(directory);
  return {
    protocolVersion,
    contractDigest: createHash('sha256').update(canonicalJson(documents)).digest('hex'),
    ...(local === undefined ? {} : { localIpcVersion: local.ipcVersion, localFrameDigest: local.digest }),
  };
}

const localFrameSchemaName = 'device-local-frame.schema.json';

/** The frame schema's declared pairing version and its canonical document digest, or undefined when absent. */
async function readLocalFrameSchema(directory) {
  const file = path.join(directory, localFrameSchemaName);
  const present = await fs.lstat(file).catch((error) => { if (error.code === 'ENOENT') return undefined; throw error; });
  // An HTTP-only deployment ships no frame schema; that is not an error for this reader.
  if (!present) return undefined;
  const document = await readProtocolJson(file, contractSizeLimit);
  const binding = document['x-local-binding'];
  const ipcVersion = binding?.ipc_version;
  if (!Number.isSafeInteger(ipcVersion) || ipcVersion < 1) throw new Error(`设备帧契约缺少有效的 x-local-binding.ipc_version：${directory}`);
  return { ipcVersion, digest: createHash('sha256').update(canonicalJson(document)).digest('hex') };
}

export async function readPublishedDeviceProtocol(directory) {
  const manifest = await readProtocolJson(path.join(directory, 'manifest.json'), manifestSizeLimit);
  const { protocol_version: protocolVersion, contract_digest: contractDigest } = manifest;
  if (!hasProtocolMetadata(protocolVersion, contractDigest)) throw new Error(`设备协议 manifest 缺少有效的 v11 协议版本或摘要：${directory}`);
  const actual = await readDeviceProtocolContracts(directory);
  assertSameProtocol(actual, { protocolVersion, contractDigest }, `设备协议契约 JSON 重算摘要与包内 manifest 不一致：${directory}`);
  // When this directory states the private frame identity, the manifest and the schema must agree on
  // it; a manifest that names one frame version while the schema declares another is not trustworthy.
  if (actual.localIpcVersion !== undefined) {
    const { local_ipc_version: declaredVersion, local_frame_digest: declaredDigest } = manifest;
    if (declaredVersion !== actual.localIpcVersion || declaredDigest !== actual.localFrameDigest) {
      throw new Error(`设备协议 manifest 的本机 IPC 版本或摘要与帧契约不一致：${directory}`);
    }
  }
  return actual;
}
