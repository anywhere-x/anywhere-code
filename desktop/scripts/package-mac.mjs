#!/usr/bin/env node
// macOS release packaging. The Rust Engine and Device come from the npm platform packages installed under
// the backend's node_modules (@anywhere-x/engine-<os>-<cpu> and @anywhere-x/device-<os>-<cpu>); nothing is
// compiled here and no source tree outside this checkout is read. The one exception is `--engine local`,
// which first puts the pair built from the sibling engine checkout into those packages (and, with
// `local build`, builds it) through the product's own tools/local-engine.mjs.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { verifyCachedElectronZip } from './electron-cache.mjs';
import { assertSameLocalPairing, assertSameProtocol, fetchLockedPlatformPackage } from './device-artifact-common.mjs';
import {
  stageRustDeviceArtifact, readRustDeviceArtifact, readStagedRustDeviceArtifact,
  resourceDirectory as rustDeviceResourceDirectory, buildRustDeviceRuntime,
} from './rust-device-runtime-artifact.mjs';
import {
  nativeEngineManifestName, readEngineSource, readPackagedEngineProtocol, releaseEngineManifest,
  stageMacNativeArtifacts, validateMacNativeArtifacts,
} from './remote-device-runtime-engine.mjs';
import { ENGINE_SOURCE_HELP, EngineSourceArgumentError, applyEngineSource, parseEngineSource } from './engine-source-option.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let output = path.join(root, 'release');
let checkRustRuntimeOnly = false;
let checkAppOnly = false;
let suppliedElectronZip;
// A release carries the Rust Linux Device for SSH targets: from an explicit --rust-device-runtime-dir, or
// built from the @anywhere-x/device-linux-x64 platform package when that package is installed.
let rustDeviceRuntimeInput;
// The verified identity of the caller's source package; the final App resources are compared against it.
let rustDeviceSource;
// Which pair the release ships: the installed npm packages, or the sibling checkout's local build.
let engineSource = { kind: 'npm' };
const args = process.argv.slice(2);
const options = new Set(['--electron-zip', '--out', '--rust-device-runtime-dir', '--engine', '--check-rust-device-runtime', '--check-app', '--help', '-h']);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--engine') {
    // `--engine`, `--engine npm`, `--engine local` and `--engine local build`; the choice is settled
    // here, before anything is read, so a bad value refuses the whole run at once.
    const rest = args.slice(i + 1).filter(value => value !== '--');
    const following = [];
    for (const value of rest) {
      if (options.has(value)) break;
      following.push(value);
    }
    try {
      engineSource = parseEngineSource(following);
    } catch (error) {
      // A wrong value is a usage error: say which, and stop before anything is read or built.
      if (!(error instanceof EngineSourceArgumentError)) throw error;
      console.error(`参数错误：${error.message}`);
      console.error(ENGINE_SOURCE_HELP);
      process.exit(2);
    }
    i += following.length;
    continue;
  }
  if (args[i] === '--help' || args[i] === '-h') {
    console.log('用法：./package-mac.sh [--engine [npm|local [build]]] [--electron-zip <官方归档>] [--rust-device-runtime-dir <Rust Linux Device 安装包目录>] [--check-rust-device-runtime] [--check-app] [--out 输出目录]\n' +
      ENGINE_SOURCE_HELP + '\n' +
      'Engine 与 Device 取自 backend 已安装的平台包 @anywhere-x/engine-darwin-<cpu> 与 @anywhere-x/device-darwin-<cpu>，架构即本机，不交叉编译。\n' +
      '--rust-device-runtime-dir 提供已构建并配对的 Rust Linux x64 Device 安装包；省略时从已安装的 @anywhere-x/device-linux-x64 平台包生成（未安装则打包失败）。\n' +
      '--check-rust-device-runtime 只校验安装包与本构建协议的配对，未指定目录时读取 release/rust-device-runtime。\n' +
      '--check-app 在临时目录装配、安装、启动和检查 App，可以省略安装包。\n' +
      '生成对应架构的 DMG 安装包、自包含 .app 和 ZIP。');
    process.exit(0);
  }
  if (args[i] === '--arch') {
    // Platform packages are installed for the host's os/cpu only, so another architecture cannot be packaged here.
    throw new Error(`--arch 已不再支持：Engine 与 Device 取自本机（${process.arch}）已安装的平台包，无法交叉打包 ${args[i + 1] ?? '(缺少值)'}。请在目标架构的 Mac 上打包。`);
  }
  if (args[i] === '--check-rust-device-runtime') { checkRustRuntimeOnly = true; continue; }
  if (args[i] === '--check-app') { checkAppOnly = true; continue; }
  if (!args[i + 1] || options.has(args[i + 1])) throw new Error(`未知或缺少参数：${args[i]}`);
  if (args[i] === '--rust-device-runtime-dir') rustDeviceRuntimeInput = path.resolve(args[++i]);
  // Resolve symlinks: on macOS the temp dir is under /var, a symlink.
  else if (args[i] === '--electron-zip') suppliedElectronZip = path.resolve(args[++i]);
  else if (args[i] === '--out') output = path.resolve(args[++i]);
  else throw new Error(`未知参数：${args[i]}`);
}
const arch = process.arch;
if (!checkRustRuntimeOnly && process.platform !== 'darwin') throw new Error('本打包脚本仅支持在 macOS 上运行。');
if (checkRustRuntimeOnly && checkAppOnly) throw new Error('--check-app 与 --check-rust-device-runtime 需要分别执行');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) throw new Error('请使用 Node.js 22.12+。');

function run(command, argv, cwd = root, extraEnv = {}) {
  console.log(`→ ${path.basename(command)} ${argv.join(' ')}`);
  execFileSync(command, argv, { cwd, stdio: 'inherit', env: { ...process.env, ...extraEnv } });
}
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const productPackages = ['desktop', 'backend', 'frontend'];
const npmCi = ['ci', '--include=dev', '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund'];
const importFrom = (require, name) => import(pathToFileURL(require.resolve(name)).href);

/** The Rust programs a release ships, staged as the pair the App installs and validated by the App reader. */
async function stageNativeRelease(temporary) {
  const source = await readEngineSource(root);
  const staging = path.join(temporary, 'native-release');
  await fs.mkdir(path.join(staging, 'bin'), { recursive: true });
  for (const kind of ['engine', 'device']) {
    await fs.copyFile(source[kind].file, path.join(staging, 'bin', `anywhere-${kind}`), fs.constants.COPYFILE_EXCL);
  }
  const manifest = releaseEngineManifest(source);
  await fs.writeFile(path.join(staging, nativeEngineManifestName), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  const native = await validateMacNativeArtifacts(path.join(staging, nativeEngineManifestName), arch);
  assertSameLocalPairing(native.expectedProtocol, source.protocol, 'Rust 产物与本构建声明的设备协议不一致');
  return { source, manifest, native };
}

/**
 * The Rust Linux Device for SSH targets. An explicit directory wins; otherwise the package is built from
 * the @anywhere-x/device-linux-x64 platform package, fetched from the registry as the backend's lockfile
 * pins it — npm does not install a package whose os is not this host's, and a release carries this one
 * for another machine, so the packager takes it as a resource and checks it against the lockfile's
 * integrity. The result is verified against the protocol this release declares.
 */
/** The unpacked `@anywhere-x/device-linux-x64` platform package, fetched under `temporary`. */
async function linuxDevicePlatformDirectory(into = temporary) {
  const name = '@anywhere-x/device-linux-x64';
  try {
    return path.dirname(createRequire(path.join(root, 'backend', 'package.json')).resolve(`${name}/manifest.json`));
  } catch {
    // Not in this host's install tree, as expected off Linux: fetch it as the lockfile pins it.
  }
  try {
    const fetched = await fetchLockedPlatformPackage({ product: root, name, into: path.join(into, 'linux-device-platform') });
    console.log(`→ ${name}@${fetched.version} 按锁文件下载并校验（${fetched.integrity.slice(0, 20)}…）`);
    return fetched.directory;
  } catch (cause) {
    throw new Error(`发布包必须携带配对的 Rust Linux x64 Device：${cause.message} 也可用 --rust-device-runtime-dir 直接提供已构建的安装包。`, { cause });
  }
}

async function linuxDevicePackage(temporary, expectedProtocol) {
  if (rustDeviceRuntimeInput !== undefined) {
    rustDeviceSource = await readRustDeviceArtifact(rustDeviceRuntimeInput, { verify: true, expectedProtocol });
    return rustDeviceRuntimeInput;
  }
  const linux = await linuxDevicePlatformDirectory();
  const out = path.join(temporary, 'linux-device-package');
  // The build returns the outer manifest it wrote; the comparison below reads the reader's shape.
  // The two name the archive digest differently (sha256 and digest), so the manifest is read back
  // through the same reader the App uses, and what is compared is what the App will see.
  const built = await buildRustDeviceRuntime({ source: linux, out, expectedProtocol });
  rustDeviceSource = { deviceSha256: built.deviceSha256, digest: built.sha256 };
  rustDeviceRuntimeInput = out;
  return out;
}

async function copy(source, target) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.cp(source, target, { recursive: true, verbatimSymlinks: true, filter: async file => {
    if (path.basename(file) === '.DS_Store') return false;
    const stat = await fs.lstat(file);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error(`包内资源需要普通文件或目录：${file}`);
    return true;
  } });
}

async function stageElectronZip(require, desktopRoot, productManifest, temporary) {
  const packageJson = require.resolve('electron/package.json');
  const { version } = await readJson(packageJson);
  const lock = await readJson(path.join(desktopRoot, 'package-lock.json'));
  if (version !== productManifest.devDependencies?.electron || version !== lock.packages?.['node_modules/electron']?.version) {
    throw new Error('Electron 的安装版本与产品锁定版本不一致');
  }
  const zipName = `electron-v${version}-darwin-${arch}.zip`;
  const checksums = await readJson(path.join(path.dirname(packageJson), 'checksums.json'));
  const expected = checksums[zipName];
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`锁定的 Electron 缺少 ${zipName} 的 SHA-256`);
  const source = suppliedElectronZip ?? await (await importFrom(require, '@electron/get')).downloadArtifact({
    version, artifactName: 'electron', platform: 'darwin', arch, checksums,
  });
  const directory = path.join(temporary, 'electron');
  await fs.mkdir(directory);
  const zip = path.join(directory, zipName);
  await fs.copyFile(source, zip, fs.constants.COPYFILE_EXCL);
  const { actual } = await verifyCachedElectronZip(zip, expected);
  console.log(`→ 校验官方 Electron ${zipName}（SHA-256 ${actual}）`);
  return { electronVersion: version, electronZipDir: directory };
}


let temporary, mountedInstaller;
async function verifyBundledRuntime(app) {
  const resources = path.join(app, 'Contents/Resources');
  const appRoot = path.join(resources, 'app');
  const native = await validateMacNativeArtifacts(path.join(appRoot, 'engine', nativeEngineManifestName), arch);
  for (const kind of ['engine', 'device']) {
    if (native.manifest[kind].path !== `bin/anywhere-${kind}`) throw new Error(`随包 ${kind} 路径与桌面启动约定不一致`);
    run('codesign', ['--verify', '--strict', native.files[kind]]);
  }
  await readPackagedEngineProtocol(appRoot, native.expectedProtocol);
  // A release always carries the Rust Device package, so the FINAL resources must actually hold it (only
  // --check-app may omit it, and then there is no `rustDeviceSource`). `readStagedRustDeviceArtifact`
  // re-verifies the shipped bytes and protocol, so a packager that dropped or altered the resource fails here.
  if (rustDeviceSource) {
    const staged = await readStagedRustDeviceArtifact(resources, { verify: true, expectedProtocol: native.expectedProtocol });
    if (staged.deviceSha256 !== rustDeviceSource.deviceSha256 || staged.digest !== rustDeviceSource.digest) {
      throw new Error('随包 Rust Device 资源与源包不一致：最终内容的 SHA-256 或归档摘要与源清单不同');
    }
    console.log(`→ 随包 Rust Device 资源已核对（device ${staged.deviceSha256}，协议 v${staged.protocol.protocol_version}，本机 IPC v${staged.protocol.local_ipc_version}）`);
  }
}

async function checkInstalledApp(app, desktopRoot) {
  await verifyBundledRuntime(app);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  // The target's own Electron runs this check.
  run(path.join(app, 'Contents/MacOS/Anywhere'),
    [path.join(desktopRoot, 'scripts/check-mac-bundle.cjs'), app], desktopRoot,
    { ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '', NODE_PATH: '' });
}

if (checkRustRuntimeOnly) {
  rustDeviceRuntimeInput ??= path.join(root, 'release', rustDeviceResourceDirectory);
  try {
    const expectedProtocol = (await readEngineSource(root)).protocol;
    let rust;
    try { rust = await readRustDeviceArtifact(rustDeviceRuntimeInput, { verify: true, expectedProtocol }); }
    catch (error) { throw new Error(`${error.message}。请以 --rust-device-runtime-dir 指定已验证的目录`); }
    console.log(`Rust Device 安装包校验通过：${rustDeviceRuntimeInput}（device ${rust.deviceSha256}，协议 v${rust.protocol.protocol_version}，本机 IPC v${rust.protocol.local_ipc_version}）`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}

try {
  if (process.versions.electron) throw new Error('请使用宿主 Node.js 打包，而不是 Electron。');
  const { freezeSourceInputs } = await import('./source-workspace.mjs');
  const source = await readEngineSource(root);
  // A release always carries the Rust Linux Device; only --check-app, a local test install, may omit it.
  if (!checkAppOnly) {
    // A release is built from registry packages only: every @anywhere-x dependency must be an exact, locked,
    // registry-resolved version with integrity, the same in all three workspaces. Checked before anything is
    // snapshotted or built, as the Windows entry does; a local --check-app install may skip it.
    run(process.execPath, [path.join(root, 'scripts/check-engine-pin.mjs')]);
    // Both Linux Device inputs are checked before a snapshot is taken or anything is built, so a release that
    // cannot carry its Device fails in seconds: the explicit package must pair, or the Linux platform
    // package must be obtainable as the lockfile pins it, for the release to build the package from.
    if (rustDeviceRuntimeInput !== undefined) {
      // Name what is wrong with an explicit package and the way out, as the Windows entry does.
      try { rustDeviceSource = await readRustDeviceArtifact(rustDeviceRuntimeInput, { verify: true }); }
      catch (error) { throw new Error(`发布包必须携带配对的 Rust Linux x64 Device，${rustDeviceRuntimeInput} 不可用：${error.message}。请指定配对的预构建包。`); }
      try { assertSameProtocol(rustDeviceSource.protocol, source.protocol, '指定的 Rust Linux Device 安装包与本构建的设备协议不一致'); }
      catch (error) { throw new Error(`发布包必须携带配对的 Rust Linux x64 Device，${rustDeviceRuntimeInput} 不可用：${error.message}。请指定配对的预构建包。`); }
    } else {
      // Only whether the platform package can be had is checked here, into a scratch directory of its own;
      // the package itself is built later from a fetch into the package's own temporary directory.
      const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-package-check-'));
      try { await linuxDevicePlatformDirectory(scratch); } finally { await fs.rm(scratch, { recursive: true, force: true }); }
    }
  }
  temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-package-')));
  const snapshot = path.join(temporary, 'sources');
  const product = path.join(snapshot, path.basename(root));
  await freezeSourceInputs(root, product, [...productPackages, 'contracts', 'shared']);
  const desktopRoot = path.join(product, 'desktop');
  // Before the pair is read: the helper replaces the two executables inside the installed platform
  // packages (and the digest each manifest records), or refuses with what is missing. A later `npm ci`
  // in this run restores the published files; the pair staged below was already taken by then.
  applyEngineSource(root, engineSource, run);
  const { native } = await stageNativeRelease(temporary);
  if (!checkAppOnly) await linuxDevicePackage(temporary, native.expectedProtocol);

  for (const name of productPackages) {
    const directory = path.join(product, name);
    run('npm', npmCi, directory);
    run('npm', ['run', 'build'], directory);
  }
  const backendRoot = path.join(product, 'backend');
  const require = createRequire(path.join(desktopRoot, 'package.json'));
  const manifest = await readJson(path.join(desktopRoot, 'package.json'));
  const { electronVersion, electronZipDir } = await stageElectronZip(require, desktopRoot, manifest, temporary);
  const { installProductionDependencies, packProductIdentity } = await import(pathToFileURL(path.join(desktopRoot, 'scripts/production-lock.mjs')).href);
  const identityPackages = await packProductIdentity(product, temporary);
  const appDir = path.join(temporary, 'app');
  await fs.mkdir(appDir);
  await copy(path.join(desktopRoot, 'dist'), path.join(appDir, 'desktop/dist'));
  await copy(path.join(backendRoot, 'dist'), path.join(appDir, 'backend/dist'));
  for (const name of ['builtin-skills', 'builtin-subagents']) await copy(path.join(backendRoot, name), path.join(appDir, 'backend', name));
  await copy(path.join(product, 'frontend/dist'), path.join(appDir, 'frontend/dist'));
  await copy(path.join(product, 'frontend/public/branding/logo_dark.png'), path.join(appDir, 'frontend/public/branding/logo_dark.png'));
  await copy(path.join(product, 'frontend/public/branding/app-icon.png'), path.join(appDir, 'frontend/public/branding/app-icon.png'));
  const stagedNative = await stageMacNativeArtifacts(native, appDir, file => run('codesign', ['--force', '--sign', '-', file]));
  await installProductionDependencies({ product, appDir, packed: identityPackages, npm: (args, cwd) => run('npm', args, cwd) });
  const installedProtocol = await readPackagedEngineProtocol(appDir, stagedNative.expectedProtocol);
  // A release always carries the Rust Linux Device package. The local --check-app preview may omit it.
  const stagedRustDevice = rustDeviceSource
    ? await stageRustDeviceArtifact(rustDeviceRuntimeInput, temporary, { expectedProtocol: installedProtocol })
    : undefined;
  const { rebuild } = await importFrom(require, '@electron/rebuild');
  console.log(`→ 在临时目录为 Electron 重建 SQLite（目标架构 ${arch}，开发依赖保持原样）`);
  await rebuild({ buildPath: path.join(appDir, 'backend'), electronVersion, arch, onlyModules: ['better-sqlite3'], force: true });

  const iconset = path.join(temporary, 'app.iconset');
  await fs.mkdir(iconset);
  const logo = path.join(product, 'frontend/public/branding/app-icon.png');
  for (const size of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
    run('sips', ['-z', String(size * scale), String(size * scale), logo, '--out', path.join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`)]);
  }
  const icon = path.join(temporary, 'app.icns');
  run('iconutil', ['-c', 'icns', iconset, '-o', icon]);
  const { packager } = await importFrom(require, '@electron/packager');
  const [packed] = await packager({ dir: appDir, out: path.join(temporary, 'packed'), name: 'Anywhere', platform: 'darwin', arch, electronVersion, electronZipDir, appBundleId: 'com.anywhere.code', appVersion: manifest.version, icon, asar: false, prune: false, overwrite: false,
    extraResource: stagedRustDevice ? [path.join(temporary, rustDeviceResourceDirectory)] : [] });
  const app = path.join(packed, 'Anywhere.app');
  await verifyBundledRuntime(app);
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  if (checkAppOnly) {
    const applications = path.join(temporary, 'Applications');
    await fs.mkdir(applications, { mode: 0o700 });
    const installedApp = path.join(applications, 'Anywhere.app');
    run('ditto', [app, installedApp]);
    await checkInstalledApp(installedApp, desktopRoot);
    run(process.execPath, [path.join(desktopRoot, 'test/check-mac-launch.cjs'), installedApp, electronVersion], desktopRoot);
    console.log('临时安装的 macOS App 已通过启动、退出及包内自检。');
  } else {
    await writeRelease(app, manifest, desktopRoot);
  }
} catch (error) {
  console.error(`打包失败：${error.message}`);
  process.exitCode = 1;
} finally {
  if (mountedInstaller) {
    console.error(`安装映像仍挂载于 ${mountedInstaller}，保留临时目录；请推出映像后再清理。`);
  } else if (temporary) await fs.rm(temporary, { recursive: true, force: true });
}

async function writeRelease(app, manifest, desktopRoot) {
  const baseName = `Anywhere-${manifest.version}-mac-${arch}`;
  const stage = path.join(temporary, 'verified-release');
  await fs.mkdir(stage);
  const stagedApp = path.join(stage, 'Anywhere.app');
  run('ditto', [app, stagedApp]);
  await checkInstalledApp(stagedApp, desktopRoot);

  const stagedZip = path.join(stage, `${baseName}.zip`);
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', stagedApp, stagedZip]);
  const installerSource = path.join(temporary, 'installer');
  await fs.mkdir(installerSource);
  // Signed resources are copied verbatim.
  run('ditto', [stagedApp, path.join(installerSource, 'Anywhere.app')]);
  await fs.symlink('/Applications', path.join(installerSource, 'Applications'));
  await fs.writeFile(path.join(installerSource, '安装说明.txt'),
    `Anywhere 安装\n\n1. 将 Anywhere.app 拖到 Applications（应用程序）。\n2. 从“应用程序”打开 Anywhere.app。\n3. 安装完成后推出磁盘映像。\n\n仅适用于${arch === 'arm64' ? ' Apple 芯片' : ' Intel 芯片'} Mac。\n应用已内置运行环境，无需另外安装。\n数据保存在 ~/.anywhere-code，更新应用不会删除该目录。\n当前版本尚未做 Apple 公证。\n`);
  const stagedDmg = path.join(stage, `${baseName}.dmg`);
  run('hdiutil', ['create', '-volname', 'Anywhere', '-srcfolder', installerSource,
    '-fs', 'HFS+', '-format', 'UDZO', stagedDmg]);
  run('hdiutil', ['verify', stagedDmg]);
  const mountpoint = path.join(temporary, 'mounted-installer');
  await fs.mkdir(mountpoint);
  run('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mountpoint, stagedDmg]);
  mountedInstaller = mountpoint;
  try {
    if (await fs.readlink(path.join(mountpoint, 'Applications')) !== '/Applications')
      throw new Error('DMG 缺少正确的“应用程序”安装快捷方式');
    await checkInstalledApp(path.join(mountpoint, 'Anywhere.app'), desktopRoot);
  } finally {
    run('hdiutil', ['detach', mountpoint]);
    mountedInstaller = undefined;
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const destination = path.join(output, `${baseName}-${stamp}`);
  await fs.mkdir(output, { recursive: true });
  await fs.mkdir(destination);
  const finalApp = path.join(destination, 'Anywhere.app');
  const zip = path.join(destination, path.basename(stagedZip));
  const dmg = path.join(destination, path.basename(stagedDmg));
  try {
    run('ditto', [stagedApp, finalApp]);
    run('codesign', ['--verify', '--deep', '--strict', finalApp]);
    await fs.copyFile(stagedZip, zip, fs.constants.COPYFILE_EXCL);
    await fs.copyFile(stagedDmg, dmg, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    await fs.rm(destination, { recursive: true, force: true });
    throw error;
  }
  console.log(`\n打包完成\nDMG 安装包: ${dmg}\nApp: ${finalApp}\nZIP: ${zip}\n安装: 打开 DMG，将 Anywhere 拖到 Applications\n签名: 本机临时签名（未做 Apple 公证）`);
}
