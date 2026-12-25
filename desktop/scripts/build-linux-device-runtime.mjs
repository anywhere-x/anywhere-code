import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { buildLockedRustBinaries } from './build-mac-native-artifacts.mjs';
import { buildRustDeviceRuntime, minimumGlibc, readRustDeviceArtifact } from './rust-device-runtime-artifact.mjs';

const target = 'x86_64-unknown-linux-gnu';
const zigTarget = `x86_64-linux-gnu.${minimumGlibc}`;

export async function resolveLinuxDeviceZig() {
  const override = process.env.ANYWHERE_ZIG;
  const host = { arm64: 'aarch64', x64: 'x86_64' }[process.arch];
  const installedZig = path.join(homedir(), '.local/share/anywhere/zig', `zig-${host}-macos-0.17.1`, 'zig');
  const candidates = override ? [path.resolve(override)] : [
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.resolve(dir, 'zig')),
    installedZig,
  ];
  for (const file of candidates) {
    const stat = await fs.stat(file).catch(() => undefined);
    if (stat?.isFile() && await fs.access(file, constants.X_OK).then(() => true, () => false)) return file;
  }
  throw new Error(override ? `ANYWHERE_ZIG 指向的文件不可执行：${candidates[0]}`
    : `交叉构建 Rust Linux x64 Device 需要 Zig。未在用户工具目录（${installedZig}）或 PATH 找到可执行文件。可用 ANYWHERE_ZIG 指定已安装的 Zig，或用 --rust-device-runtime-dir 提供可信的预构建包。`);
}

// Both cc-rs and Rust's linker use the same Zig driver. The cc-rs target uses Rust's spelling,
// and rustc passes some GNU linker flags directly: adapt both without changing the glibc target.
const zigCc = `const args = ['cc', '-target', ${JSON.stringify(zigTarget)}];
for (let i = 0; i < input.length; i++) {
  const arg = input[i];
  if (arg === '--target' || arg === '-target') { i++; continue; }
  if (arg.startsWith('--target=') || arg.startsWith('-target=')) continue;
  if (['--as-needed', '--eh-frame-hdr', '--gc-sections', '--strip-debug'].includes(arg)) args.push('-Wl,' + arg);
  else args.push(arg);
}`;

function zigWrapper(zig, argsSource) {
  return `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const input = process.argv.slice(2);
${argsSource}
const result = spawnSync(${JSON.stringify(zig)}, args, { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
`;
}

async function prepareZigWrappers(zig, temporary) {
  const sources = [zigWrapper(zig, zigCc), zigWrapper(zig, "const args = ['ar', ...input];")];
  const directory = path.join(temporary, 'zig-wrappers');
  const names = ['zig-cc.cjs', 'zig-ar.cjs'];
  const files = names.map(name => path.join(directory, name));
  await fs.mkdir(directory);
  await Promise.all(files.map((file, index) => fs.writeFile(file, sources[index], { mode: 0o700, flag: 'wx' })));
  return files;
}

export async function buildLinuxDeviceRuntime({ engine, zig, temporary, out, expectedProtocol }) {
  const [cc, ar] = await prepareZigWrappers(zig, temporary);
  console.log(`→ 构建当前引擎源码的 Rust Linux x64 Device（glibc ${minimumGlibc}）`);
  const { directories: [deviceDir], env } = buildLockedRustBinaries({
    engine, target, temporary, binaries: ['anywhere-device'],
    extraEnv: {
      PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
      [`CC_${target}`]: cc, [`AR_${target}`]: ar, CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER: cc,
    },
  });
  const staging = path.join(temporary, 'linux-device-input');
  await fs.mkdir(staging);
  execFileSync(process.execPath, [path.join(engine, 'scripts/stage-native-artifacts.mjs'),
    '--device-only', '--device-dir', deviceDir, '--staging-dir', staging, '--target', target],
  { cwd: engine, env, stdio: ['ignore', 'ignore', 'inherit'] });
  await buildRustDeviceRuntime({ source: staging, out, expectedProtocol });
  const artifact = await readRustDeviceArtifact(out, { verify: true, expectedProtocol });
  console.log(`→ Rust Linux Device 安装包已就绪（device ${artifact.deviceSha256}，协议 v${artifact.protocol.protocolVersion}）`);
  return artifact;
}
