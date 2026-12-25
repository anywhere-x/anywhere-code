import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveCargo } from '../../tools/find-cargo.mjs';
import { npmInvocation } from './npm-command.mjs';
import { assertSameLocalPairing } from './device-artifact-common.mjs';
import { nativeEngineManifestName, readNativeEngineArtifacts, validateNativeEngineArtifacts } from './remote-device-runtime-engine.mjs';

const deviceKinds = ['device'];

/** The npm package name a platform package carries for this target; the packer derives it the same way. */
function devicePlatformPackage(platform, arch) {
  if (platform !== 'darwin' || !['arm64', 'x64'].includes(arch)) throw new Error(`不支持的 Device 平台包目标：${platform}/${arch}`);
  return `@anywhere-x/device-${platform}-${arch}`;
}

/**
 * Install a Device platform-package tarball into a throwaway project outside every repository and
 * return the installed package directory. npm only unpacks here: it is not trusted to select the
 * target, because for a `file:` tarball npm installs regardless of --os/--cpu (verified). The caller
 * verifies the installed bytes against the target afterwards.
 *
 * npm resolves its project root by walking up for the nearest package.json, so an install aimed at a
 * directory inside a checkout would rewrite that checkout's manifest and lock. Both guards below
 * compare real paths and run before anything is written.
 */
export async function installDevicePlatformPackage(tarball, { platform, arch, project, env = process.env, run = spawnSync }) {
  devicePlatformPackage(platform, arch); // reject an unsupported target before touching the filesystem
  const stat = await fs.lstat(tarball);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Device 平台包 tarball 必须是普通文件：${tarball}`);
  // Guard 1 comes before anything is created: no package.json may exist above the project, or npm would
  // treat that ancestor as the root and rewrite a checkout's manifest and lock.
  for (let directory = path.dirname(path.resolve(project));; directory = path.dirname(directory)) {
    if (existsSync(path.join(directory, 'package.json'))) {
      throw new Error(`Device 平台包的临时安装目录之上存在 package.json，npm 会把它当作项目根：${directory}`);
    }
    if (path.dirname(directory) === directory) break;
  }
  await fs.mkdir(project, { recursive: true });
  const projectReal = await fs.realpath(project);
  // Guard 2: a private manifest of our own, so the project root is exactly this directory.
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'anywhere-device-platform-install', private: true }) + '\n');
  const isolated = {
    HOME: project, PATH: env.PATH ?? '', TMPDIR: project, CI: 'true', NO_PROXY: '127.0.0.1,localhost,::1',
    npm_config_cache: path.join(project, '.npm-cache'), npm_config_update_notifier: 'false',
    // Nothing may be fetched: only the given tarball is installable.
    npm_config_registry: 'http://127.0.0.1:9/', npm_config_os: platform, npm_config_cpu: arch,
  };
  const options = { cwd: project, env: isolated, encoding: 'utf8' };
  const where = npmInvocation(['prefix'], { env: isolated });
  const prefix = run(where.file, where.args, options);
  if (prefix.error) throw prefix.error;
  if (prefix.status !== 0) throw new Error(`无法确认 Device 平台包的 npm 项目根（${prefix.signal ?? prefix.status}）。`);
  // Guard 3: npm's own answer must be this project's real path, not a checkout.
  const resolved = await fs.realpath(prefix.stdout.trim());
  if (resolved !== projectReal) {
    throw new Error(`Device 平台包的 npm 项目根不是临时目录：npm 指向 ${resolved}，预期 ${projectReal}`);
  }
  // Target flags are always passed explicitly. They do not by themselves make npm install a package of
  // another CPU: on an arm64 host npm refuses an x64-declared package with EBADPLATFORM whatever --cpu
  // says (measured). Only --force lifts that, so it is used solely for the cross-CPU case and nothing
  // else: --ignore-scripts still suppresses lifecycle scripts and a tampered tarball is still refused.
  const crossCpu = arch !== process.arch;
  const invocation = npmInvocation(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error',
    `--os=${platform}`, `--cpu=${arch}`, ...(crossCpu ? ['--force'] : []), tarball], { env: isolated });
  const installed = run(invocation.file, invocation.args, options);
  if (installed.error) throw installed.error;
  if (installed.status !== 0) {
    const hint = /EBADPLATFORM/.test(installed.stderr ?? '')
      ? `npm 拒绝为 ${platform}/${arch} 安装该平台包（当前宿主 ${process.platform}/${process.arch}）。`
      : '';
    throw new Error(`Device 平台包安装失败（${installed.signal ?? installed.status}）。${hint}\n${installed.stderr}`);
  }
  // Discover what npm actually installed instead of assuming the requested name: npm does not enforce
  // --os/--cpu for a `file:` tarball, so the tarball may carry another target. Exactly one package must
  // have landed, and verification judges it by its own declared and actual contents.
  const scope = path.join(project, 'node_modules', '@anywhere-x');
  const landed = (await fs.readdir(scope, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name);
  if (landed.length !== 1) throw new Error(`Device 平台包安装后应恰好得到一个包，实际：${landed.join(', ') || '（无）'}`);
  return path.join(scope, landed[0]);
}

/**
 * Verify an installed Device platform package against the staging manifest the Engine came from, and
 * return the executable. Three independent SHA-256 values must agree: the installed bytes, the package's
 * own manifest, and the staging manifest. That is what proves the Device is from the same build as the
 * Engine that will sit beside it in the App.
 */
export async function verifyInstalledDevicePackage(directory, { platform, arch, staging }) {
  // The package's own name must carry the target: this is the first guard, and it is what refuses a
  // wrong-architecture tarball that npm installed anyway.
  const pkg = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
  if (pkg?.name !== devicePlatformPackage(platform, arch) || JSON.stringify(pkg.os) !== JSON.stringify([platform]) || JSON.stringify(pkg.cpu) !== JSON.stringify([arch])) {
    throw new Error(`Device 平台包声明与目标 ${platform}/${arch} 不符：实际 ${pkg?.name} os=${JSON.stringify(pkg.os)} cpu=${JSON.stringify(pkg.cpu)}`);
  }
  // Reuse every manifest, path, symlink and SHA-256 guard, then the real Mach-O header for the target arch.
  // The App runs this Device locally, so the platform package's manifest must state the frame pairing too.
  const installed = await validateNativeEngineArtifacts(path.join(directory, nativeEngineManifestName), { platform, arch, kinds: deviceKinds, requireLocalPairing: true });
  const staged = await readNativeEngineArtifacts(staging, { platform, arch, kinds: deviceKinds, requireLocalPairing: true });
  if (installed.manifest.device.sha256 !== staged.manifest.device.sha256 || installed.manifest.device.version !== staged.manifest.device.version
    || installed.expectedProtocol.contractDigest !== staged.expectedProtocol.contractDigest
    || installed.expectedProtocol.protocolVersion !== staged.expectedProtocol.protocolVersion) {
    throw new Error('Device 平台包与 Engine 所在的 staging 清单不是同一次构建：device.sha256 / version / 协议摘要不一致');
  }
  // The private frame identity is compared in full: this Device is the one the App starts locally.
  assertSameLocalPairing(installed.expectedProtocol, staged.expectedProtocol,
    'Device 平台包与 Engine 所在的 staging 清单的本机 IPC 配对不一致');
  const file = installed.files.device;
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || !(stat.mode & 0o111)) throw new Error(`Device 平台包的可执行文件必须是带执行位的普通文件：${file}`);
  return { file, sha256: installed.manifest.device.sha256, version: installed.manifest.device.version, expectedProtocol: installed.expectedProtocol };
}

/**
 * Locate npm's real CLI JS for the engine's packer, which runs it as `node <cli> pack …`. That is why a
 * wrapper must be seen through: the `npm` on PATH may be a shim that only forwards to the real npm, and
 * handing that shim to `node` would run the shim itself, never npm.
 *
 * `package-mac.mjs` runs under plain node, so the lifecycle variable `npm_execpath` is unset. The CLI is
 * therefore resolved by asking npm: `npm exec` runs a command inside an npm lifecycle, where npm sets
 * `npm_execpath` to its own CLI JS. The answer is then verified by identity — npm's package must declare
 * that very entry — so a wrapper can never make us hand the packer something that is not npm's CLI.
 */
export function npmCliPath(env = process.env) {
  let cli;
  if (process.platform === 'win32') {
    // Reuse the Windows npm launcher identity, including its installed producer fallback.
    [cli] = npmInvocation([], { env }).args;
  } else {
    const onPath = (env.PATH ?? '').split(path.delimiter).filter(Boolean)
      .map(directory => path.join(directory, 'npm'))
      .find(file => existsSync(file));
    if (!onPath) throw new Error('找不到 npm：Device 平台包打包需要 npm CLI。');
    const asked = spawnSync(onPath, ['exec', '-c', 'node -p "process.env.npm_execpath"'], { env, encoding: 'utf8', timeout: 60_000 });
    if (asked.error || asked.status !== 0) {
      throw new Error(`PATH 上的 npm 不是可用的 npm（无法取得其 CLI 路径）：${onPath}`, { cause: asked.error });
    }
    cli = asked.stdout.trim().split('\n').at(-1);
  }
  if (!path.isAbsolute(cli) || !existsSync(cli)) throw new Error(`npm 报告的 CLI 路径无效：${cli || '(空)'}`);
  const manifest = path.join(path.dirname(cli), '..', 'package.json');
  if (!existsSync(manifest)) throw new Error(`npm CLI 位置不符合预期（缺少 package.json）：${cli}`);
  const declaration = JSON.parse(readFileSync(manifest, 'utf8'));
  if (declaration.name !== 'npm' || typeof declaration.bin?.npm !== 'string' || path.join(path.dirname(cli), '..', declaration.bin.npm) !== cli) {
    throw new Error(`npm CLI 身份不符：${cli}`);
  }
  return cli;
}

/**
 * The default macOS packaging path for the Device: produce the platform package from the SAME staging
 * directory the Engine came from, install it outside every repository, and verify it. This is what makes
 * the Device in the App provably the same build as the Engine beside it.
 *
 * The packer is the engine's own `scripts/pack-device-platform.mjs`; it is run as a child process the way
 * the staging script already is, so the engine checkout stays the only place that defines the package.
 */
export async function deviceFromPlatformPackage({ engine, arch, staging, temporary, env = process.env, run = spawnSync }) {
  const platform = 'darwin';
  const out = path.join(temporary, 'device-platform');
  const options = { cwd: engine, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024 };
  const args = [path.join(engine, 'scripts/pack-device-platform.mjs'), '--staging-dir', path.dirname(staging),
    '--out-dir', out, '--npm', npmCliPath(env)];
  console.log(`→ 从同一份 staging 生成 Device 平台包（${platform}/${arch}）`);
  const result = run(process.execPath, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Device 平台包生成失败（${result.signal ?? result.status}）。`);
  let packed;
  try { packed = JSON.parse(result.stdout); } catch (error) { throw new Error('Device 平台包生成器未返回有效 JSON。', { cause: error }); }
  if (packed?.platform !== platform || packed.arch !== arch || typeof packed.tarball !== 'string' || typeof packed.sha256 !== 'string') {
    throw new Error(`Device 平台包生成器返回了意外的结果：${JSON.stringify(packed)}`);
  }
  // The packer's own digest of the staged Device must equal the staging manifest's, or it packed something else.
  const staged = await readNativeEngineArtifacts(staging, { platform, arch, kinds: deviceKinds });
  if (packed.sha256 !== staged.manifest.device.sha256) {
    throw new Error('Device 平台包生成器报告的 SHA 与 staging 清单不一致，拒绝消费。');
  }
  const installed = await installDevicePlatformPackage(packed.tarball, { platform, arch, project: path.join(temporary, 'device-install'), env, run });
  return verifyInstalledDevicePackage(installed, { platform, arch, staging });
}

/** Build the selected checkout before producing the shared native-artifact manifest. */
export async function prepareMacNativeArtifacts(options) {
  if (options.manifestPath) return options.manifestPath;
  const target = { arm64: 'aarch64-apple-darwin', x64: 'x86_64-apple-darwin' }[options.arch];
  if (!target) throw new Error(`不支持的 macOS Rust 架构：${options.arch}`);
  return prepareNativeArtifacts({ ...options, target });
}

function resolveRustBuildTool(engine, extraEnv, run) {
  const cwd = path.join(engine, 'packages/engine');
  const env = { ...process.env, ...extraEnv, RUSTUP_AUTO_INSTALL: '0' };
  let cargo;
  try {
    cargo = resolveCargo({ engineRepository: engine, workspace: cwd, env, run });
  } catch (error) {
    throw new Error(`无法启动 Rust 构建（Cargo 不可用）。请安装仓库锁定的 Rust 工具链并将可用的 Cargo 加入 PATH 后重试。${error.message}`, { cause: error });
  }
  return { command: cargo.command, cwd, env: { ...env, ...cargo.env } };
}

export function buildLockedRustBinaries({ engine, target, temporary, binaries, extraEnv, run = spawnSync }) {
  const tool = resolveRustBuildTool(engine, extraEnv, run);
  return buildRustBinaries({ tool, target, temporary, binaries, run });
}

function buildRustBinaries({ tool, target, temporary, binaries, run }) {
  const { command, cwd } = tool;
  const buildDir = path.join(temporary, 'cargo-build', target);
  const targetDir = path.join(temporary, 'cargo-output', target);
  const env = { ...tool.env, CARGO_BUILD_BUILD_DIR: buildDir, CARGO_TARGET_DIR: targetDir };
  const args = ['build', '--release', '--locked', '--offline', '--target', target,
    ...binaries.flatMap(name => ['--bin', name]), '--message-format=json-render-diagnostics'];
  const options = { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 };
  const result = run(command, args, options);
  if (result.error) throw new Error(`无法启动 Rust 构建：${result.error.message}。请准备锁定的 Cargo 工具链。`);
  if (result.status !== 0) {
    throw new Error(`Rust 构建失败（${result.signal ?? result.status}）。请核对已安装的 Rust 目标 ${target} 与锁定依赖；缺依赖时在 ${cwd} 执行 cargo fetch --locked。`);
  }
  const files = new Map();
  for (const line of result.stdout.split('\n').filter(Boolean)) {
    const event = JSON.parse(line);
    if (event.reason === 'compiler-artifact' && event.target.kind.includes('bin') && event.executable)
      files.set(event.target.name, event.executable);
  }
  const directories = binaries.map(name => {
    const executable = files.get(name);
    if (!executable) throw new Error(`Cargo 未报告本轮 ${name} 可执行文件。`);
    const relative = path.relative(targetDir, executable);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`${name} 的 Cargo 成品不在本轮输出目录内。`);
    }
    const source = lstatSync(executable, { bigint: true });
    if (!source.isFile()) throw new Error(`${name} 的 Cargo 成品必须是普通文件。`);
    // Cargo may publish a hard link to its cache even in a private target dir.
    // Detach it before staging: other builds adding or removing links can change ctime.
    if (source.nlink > 1n) {
      const detached = `${executable}.detached`;
      copyFileSync(executable, detached, constants.COPYFILE_EXCL);
      const current = lstatSync(executable, { bigint: true });
      if (current.dev !== source.dev || current.ino !== source.ino || current.size !== source.size
        || current.mtimeNs !== source.mtimeNs || current.mode !== source.mode) {
        throw new Error(`${name} 的 Cargo 成品在复制时发生变化。`);
      }
      renameSync(detached, executable);
    }
    return path.dirname(executable);
  });
  return { directories, env };
}

// Windows uses the selected compiler's host ABI when no explicit target is supplied.
export async function prepareNativeArtifacts({ engine, target, temporary, manifestPath, run = spawnSync }) {
  if (manifestPath) return manifestPath;
  const tool = resolveRustBuildTool(engine, undefined, run);
  if (!target) {
    const host = run('rustc', ['--print', 'host-tuple'], { cwd: tool.cwd, env: tool.env, encoding: 'utf8', windowsHide: true });
    target = host.stdout?.trim();
    if (host.error || host.status !== 0 || !/^x86_64-pc-windows-(?:msvc|gnu|gnullvm)$/.test(target)) {
      throw new Error('无法识别 Windows x64 Rust 主机目标。请安装并启用仓库锁定的 Windows x64 Rust/Cargo 工具链。', { cause: host.error });
    }
  }
  const binaries = ['anywhere-engine', 'anywhere-device'];
  console.log(`→ 构建当前引擎源码的 Rust Engine / Device (${target})`);
  const { directories: [engineDir, deviceDir], env } = buildRustBinaries({ tool, target, temporary, binaries, run });
  const staging = path.join(temporary, 'native-input');
  await fs.mkdir(staging);
  // The staging script runs Cargo metadata in the same workspace.
  const result = run(process.execPath, [path.join(engine, 'scripts/stage-native-artifacts.mjs'),
    '--engine-dir', engineDir, '--device-dir', deviceDir, '--staging-dir', staging, '--target', target],
  { cwd: engine, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Rust 产物清单生成失败（${result.signal ?? result.status}）。`);
  return path.join(staging, 'manifest.json');
}
