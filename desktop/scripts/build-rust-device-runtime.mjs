#!/usr/bin/env node
// Produce the Rust Device's Linux install package (desktop/scripts/rust-device-runtime-artifact.mjs)
// from a Device the engine has already verified. It never writes the product's release/ directory:
// the caller names --out. On a non-Linux host nothing here executes the Linux executable; the
// package is verified by bytes (manifest, archive digest, members, ELF header, unpacked SHA-256).
//
// Two sources, both verified by the shared native-artifact entry before anything is packed:
//   --staging-dir   the engine's scripts/stage-native-artifacts.mjs output (bin/anywhere-device + manifest.json)
//   --platform-dir  the engine's scripts/pack-device-platform.mjs --out-dir (same two files + package.json)
// The protocol the package must carry comes from the engine source this build declares, never from
// the input: a Device built for another protocol is refused as SSH_DEVICE_ARTIFACT_INCOMPATIBLE.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertSameProtocol, protocolContractsPath, readDeviceProtocolContracts, readPublishedDeviceProtocol } from './device-artifact-common.mjs';
import { buildRustDeviceRuntime, readRustDeviceArtifact, resourceDirectory } from './rust-device-runtime-artifact.mjs';

const product = path.resolve(import.meta.dirname, '../..');

function parseArgs(args) {
  const options = { engine: path.resolve(product, '../anywhere-harness'), staging: undefined, platformDir: undefined };
  const keys = { '--engine-dir': 'engine', '--staging-dir': 'staging', '--platform-dir': 'platformDir', '--out': 'out' };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = keys[args[i]];
    if (!key) throw new Error(`未知参数：${args[i]}`);
    if (seen.has(key)) throw new Error(`重复参数：${args[i]}`);
    seen.add(key);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`参数缺少值：${args[i - 1]}`);
    options[key] = path.resolve(value);
  }
  if (!seen.has('out')) throw new Error('必须用 --out 指定输出目录');
  if ((seen.has('staging') ? 1 : 0) + (seen.has('platformDir') ? 1 : 0) !== 1) {
    throw new Error('必须且只能指定一个输入：--staging-dir 或 --platform-dir');
  }
  return options;
}

/**
 * The protocol identity this build declares. The engine source's own contracts are the authority,
 * the same way package-mac.mjs and package-windows.mjs read it (readSourceEngineProtocol there).
 * When the product's installed SDK is present it is checked too, so a package cannot be built against
 * a source the shipped SDK no longer matches.
 */
async function declaredProtocol(engine) {
  const source = await readDeviceProtocolContracts(path.join(engine, 'semantic/specs/04-device/contracts'),
    path.join(engine, 'semantic/specs/05-sdk/contracts'));
  const published = path.join(product, 'backend', protocolContractsPath);
  const installed = await fs.lstat(path.join(published, 'manifest.json')).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (installed) {
    assertSameProtocol(await readPublishedDeviceProtocol(published), source, '后端已安装的 SDK 与引擎源码的设备协议不一致');
  }
  return source;
}

async function build({ engine, staging, platformDir, out }) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (process.versions.electron || major < 22 || (major === 22 && minor < 12)) throw new Error('请使用宿主 Node.js 22.12+ 构建安装包。');
  const expectedProtocol = await declaredProtocol(engine);
  const manifest = await buildRustDeviceRuntime({ source: staging ?? platformDir, out, expectedProtocol });
  // Prove the published pair as the installer will read it, including the unpacked executable's bytes.
  const artifact = await readRustDeviceArtifact(out, { verify: true, expectedProtocol });
  console.log(JSON.stringify({
    resource: resourceDirectory, out, archive: path.basename(artifact.archive), digest: artifact.digest,
    devicePath: artifact.devicePath, deviceSha256: artifact.deviceSha256, deviceVersion: artifact.deviceVersion,
    protocol: artifact.protocol, linuxExecuted: false,
  }, null, 2));
  console.log('Rust Device 安装包构建完成；Linux 上的实际监听仍须在目标平台验证。');
}

const entry = process.argv[1] && await fs.realpath(process.argv[1]).catch(() => undefined);
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法：node desktop/scripts/build-rust-device-runtime.mjs (--staging-dir <引擎 stage 目录> | --platform-dir <引擎平台包目录>) --out <输出目录> [--engine-dir ../anywhere-harness]');
  } else {
    try { await build(parseArgs(args)); }
    catch (error) { console.error(`Rust Device 安装包构建失败：${error.message}`); process.exitCode = 1; }
  }
}
