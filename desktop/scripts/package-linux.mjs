import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { downloadArtifact } from '@electron/get';
import { packager } from '@electron/packager';
import { installProductionDependencies, packProductIdentity } from './production-lock.mjs';
import { readEngineSource, releaseEngineManifest, nativeEngineManifestName,
  readPackagedEngineProtocol, validateNativeEngineArtifacts } from './remote-device-runtime-engine.mjs';
import { stageRustDeviceArtifact, readStagedRustDeviceArtifact, resourceDirectory } from './rust-device-runtime-artifact.mjs';

const require = createRequire(import.meta.url);
const { build, Platform, Arch } = require('electron-builder');
const root = path.resolve(import.meta.dirname, '../..');
const manifest = require('../package.json');
const { arch, platform } = process;
const debArch = { x64: 'amd64', arm64: 'arm64' }[arch];
if (platform !== 'linux' || !debArch) throw new Error('Package on native Linux x64 or ARM64');
const executableName = 'anywhere-code';
const base = `Anywhere-${manifest.version}-linux-${arch}`;
const output = path.join(root, 'release', base);
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-linux-'));
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
const npm = (args, cwd) => run('npm', args, cwd);

async function verify(directory, source, remote) {
  const resources = path.join(directory, 'resources');
  const app = path.join(resources, 'app');
  const native = await validateNativeEngineArtifacts(path.join(app, 'engine', nativeEngineManifestName), { platform, arch });
  for (const kind of ['engine', 'device']) assert.equal(native.manifest[kind].sha256, source[kind].sha256);
  await readPackagedEngineProtocol(app, source.protocol);
  const device = await readStagedRustDeviceArtifact(resources, { verify: true, expectedProtocol: source.protocol });
  assert.equal(device.digest, remote.digest);
  execFileSync(path.join(directory, executableName), [path.join(import.meta.dirname, 'check-mac-bundle.cjs'), directory],
    { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
}

try {
  run(process.execPath, ['scripts/check-engine-pin.mjs']);
  const source = await readEngineSource(root);
  const remote = await stageRustDeviceArtifact(path.join(root, 'release', resourceDirectory), temporary,
    { expectedProtocol: source.protocol });
  for (const project of ['backend', 'frontend', 'desktop']) npm(['run', 'build'], path.join(root, project));
  const appDir = path.join(temporary, 'app');
  for (const name of ['desktop/dist', 'backend/dist', 'backend/builtin-skills', 'backend/builtin-subagents',
    'frontend/dist', 'frontend/public/branding/logo_dark.png', 'frontend/public/branding/app-icon.png']) {
    await fs.cp(path.join(root, name), path.join(appDir, name), { recursive: true });
  }
  const native = releaseEngineManifest(source);
  await fs.mkdir(path.join(appDir, 'engine/bin'), { recursive: true });
  for (const kind of ['engine', 'device']) {
    await fs.copyFile(source[kind].file, path.join(appDir, 'engine', native[kind].path));
  }
  await fs.writeFile(path.join(appDir, 'engine', nativeEngineManifestName), JSON.stringify(native));
  const identity = await packProductIdentity(root, temporary);
  await installProductionDependencies({ product: root, appDir, packed: identity, npm });
  const electronVersion = manifest.devDependencies.electron;
  const archiveName = `electron-v${electronVersion}-linux-${arch}.zip`;
  const checksums = require('electron/checksums.json');
  assert.match(checksums[archiveName], /^[a-f0-9]{64}$/);
  const zip = await downloadArtifact({ version: electronVersion, artifactName: 'electron', platform, arch, checksums });
  const electronZipDir = path.join(temporary, 'electron');
  await fs.mkdir(electronZipDir);
  await fs.copyFile(zip, path.join(electronZipDir, archiveName));
  const [packed] = await packager({ dir: appDir, out: path.join(temporary, 'packed'), name: 'Anywhere', executableName,
    platform, arch, electronVersion, electronZipDir, appVersion: manifest.version, asar: false, prune: false,
    extraResource: [path.join(temporary, resourceDirectory)] });
  await build({
    projectDir: appDir, prepackaged: packed, publish: 'never',
    targets: Platform.LINUX.createTarget(['deb', 'AppImage'], Arch[arch]),
    config: {
      appId: 'com.anywhere.code', productName: 'Anywhere', electronVersion, npmRebuild: false,
      directories: { output }, extraMetadata: { homepage: 'https://github.com/anywhere-x/anywhere-code' },
      linux: { executableName, category: 'Development', icon: path.join(root, 'frontend/public/branding/app-icon.png'),
        artifactName: base + '.${ext}', maintainer: 'Anywhere <49576096+JackQAI@users.noreply.github.com>' },
      deb: { packageName: executableName },
    },
  });
  const deb = path.join(output, base + '.deb');
  const field = key => execFileSync('dpkg-deb', ['-f', deb, key], { encoding: 'utf8' }).trim();
  assert.equal(field('Architecture'), debArch);
  assert.equal(field('Version'), manifest.version);
  assert.equal(field('Package'), executableName);
  const extracted = path.join(temporary, 'deb');
  run('dpkg-deb', ['-x', deb, extracted]);
  await verify(path.join(extracted, 'opt/Anywhere'), source, remote);
  execFileSync(path.join(output, base + '.AppImage'), ['--appimage-extract'], { cwd: temporary, stdio: ['ignore', 'ignore', 'inherit'] });
  const image = path.join(temporary, 'squashfs-root');
  await fs.access(path.join(image, 'AppRun'), fs.constants.X_OK);
  await verify(image, source, remote);
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
