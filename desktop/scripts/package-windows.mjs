#!/usr/bin/env node
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { npmInvocation } from './npm-command.mjs';
import { readRustDeviceArtifact, readStagedRustDeviceArtifact, resourceDirectory as rustDeviceResourceDirectory, stageRustDeviceArtifact } from './rust-device-runtime-artifact.mjs';
import { assertSameLocalPairing } from './device-artifact-common.mjs';
import { ENGINE_SOURCE_HELP, EngineSourceArgumentError, applyEngineSource, parseEngineSource } from './engine-source-option.mjs';
import { nativeEngineManifestName, readEngineSource, readNativeEngineArtifacts, readPackagedEngineProtocol, releaseEngineManifest } from './remote-device-runtime-engine.mjs';
const root=path.resolve(import.meta.dirname,'../..'),desktop=path.join(root,'desktop');
let output=path.join(root,'release'),electronZip,expectedElectronSha,preview=false,checkRustRuntimeOnly=false;
// Required for a release, exactly as on macOS: the ordinary SSH device runs the Rust Device executor only, so a
// package without it would refuse every SSH device. Same directory convention (`release/rust-device-runtime/`),
// overridable with --rust-device-runtime-dir. Only --acceptance-preview, a local test install that is not a
// release, may omit it.
let rustDeviceRuntimeInput=path.join(output,rustDeviceResourceDirectory);
// The verified identity of the caller's source package; the final resources are compared against it.
let rustDeviceSource;
// Which pair the release ships: the installed npm packages, or the sibling checkout's local build.
let engineSourceChoice = { kind: 'npm' };
for(let i=2;i<process.argv.length;i++){
  const arg=process.argv[i];
  if(arg==='--help'){console.log('Windows x64: package-windows.ps1 [--engine [npm|local [build]]] [--acceptance-preview] [--electron-zip <offline official.zip> --electron-sha256 <sha256>] [--rust-device-runtime-dir <verified Rust Linux Device package>] [--check-rust-device-runtime] [--out <directory>]\nEngine 与 Device 取自 backend 已安装的平台包 @anywhere-x/engine-win32-x64 与 @anywhere-x/device-win32-x64，不编译。\n--check-rust-device-runtime verifies the Rust Linux Device package against the declared Engine protocol.\n--rust-device-runtime-dir defaults to release/rust-device-runtime. A release package must carry it: a missing or unusable package fails before the build. Only --acceptance-preview may omit it.');process.exit(0);}
  if(arg==='--acceptance-preview'){preview=true;continue;}
  if(arg==='--check-rust-device-runtime'){checkRustRuntimeOnly=true;continue;}
  if(arg==='--engine'){
    // `--engine`, `--engine npm`, `--engine local` and `--engine local build`; settled here, before
    // anything is read, so a wrong value refuses the whole run at once.
    const following=[];
    for(const value of process.argv.slice(i+1)){if(value.startsWith('--'))break;following.push(value);}
    try{engineSourceChoice=parseEngineSource(following);}
    catch(error){
      if(!(error instanceof EngineSourceArgumentError))throw error;
      console.error(`参数错误：${error.message}`);console.error(ENGINE_SOURCE_HELP);process.exit(2);
    }
    i+=following.length;
    continue;
  }
  if(!process.argv[i+1]||process.argv[i+1].startsWith('--'))throw new Error('Unknown or missing Windows package argument: '+arg);
  const value=process.argv[++i];
  if(arg==='--out')output=path.resolve(value);
  else if(arg==='--electron-zip')electronZip=path.resolve(value);
  else if(arg==='--electron-sha256')expectedElectronSha=value;
  else if(arg==='--rust-device-runtime-dir')rustDeviceRuntimeInput=path.resolve(value);
  else throw new Error('Unknown Windows package argument: '+arg);
}
if (checkRustRuntimeOnly) {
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
// Refuse a missing or unusable Rust Device package before anything is staged or built. The shared reader
// decides what "present and valid" means and names what is wrong; this entry only says how to produce one.
// --acceptance-preview is a local test install, not a release, so it may omit the package.
if (!preview) {
  try { rustDeviceSource = await readRustDeviceArtifact(rustDeviceRuntimeInput, { verify: true }); }
  catch (error) { throw new Error(`发布包必须携带配对的 Rust Linux x64 Device，${rustDeviceRuntimeInput} 不可用：${error.message}。请以 --rust-device-runtime-dir 指定已验证的目录`); }
}
if(process.platform!=='win32'||process.arch!=='x64')throw new Error('Native Windows x64 packaging is required');
const readJson=async file=>JSON.parse(await fs.readFile(file,'utf8'));
const sha=async file=>createHash('sha256').update(await fs.readFile(file)).digest('hex');
function run(command,args,cwd=root,extraEnv={}){console.log('→ '+path.basename(command)+' '+args.join(' '));return execFileSync(command,args,{cwd,stdio:'inherit',windowsHide:true,env:{...process.env,...extraEnv}});}
function npm(args,cwd=root){const call=npmInvocation(args);return run(call.file,call.args,cwd);}
async function copy(source,target){await fs.mkdir(path.dirname(target),{recursive:true});await fs.cp(source,target,{recursive:true,dereference:false,verbatimSymlinks:true,filter:file=>!file.split(path.sep).some(p=>p==='__pycache__'||p==='.DS_Store')&&!file.endsWith('.pyc')});}
let temporary;
try{
  // Before the pair is read: the helper replaces the two executables inside the installed platform
  // packages (and builds them first when asked), or refuses with what is missing.
  applyEngineSource(root, engineSourceChoice, (command, args, cwd) => run(command, args, cwd));
  const engineSource = await readEngineSource(root);
  const expectedProtocol = engineSource.protocol;
  const { installProductionDependencies, packProductIdentity } = await import('./production-lock.mjs');
  const desktopManifest=await readJson(path.join(desktop,'package.json'));
  const windowsArtifacts=await readJson(path.join(desktop,'scripts/windows-artifacts.json'));
  const electronLock=windowsArtifacts.electron;
  if(desktopManifest.devDependencies.electron!==electronLock.version)throw new Error('Update the declared Windows Electron artifact and checksum together with its version');
  expectedElectronSha ??= electronLock.sha256;
  if(!/^[a-f0-9]{64}$/i.test(expectedElectronSha||''))throw new Error('Electron SHA-256 must be explicit or locked');
  if(!electronZip){
    electronZip=path.join(root,'release/cache/electron',electronLock.archive);
    if(!existsSync(electronZip)){
      const {downloadArtifact}=await import('@electron/get');
      const downloaded=await downloadArtifact({version:electronLock.version,artifactName:'electron',platform:'win32',arch:'x64'});
      await fs.mkdir(path.dirname(electronZip),{recursive:true});await fs.copyFile(downloaded,electronZip,fs.constants.COPYFILE_EXCL);
    }
  }
  if (!preview) run(process.execPath, [path.join(root, 'scripts/check-engine-pin.mjs')]);
  temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-windows-package-')));
  // Stage the two platform-package executables as the pair the App installs and validate them by the App reader.
  const staging = path.join(temporary, 'native-release');
  await fs.mkdir(path.join(staging, 'bin'), { recursive: true });
  for (const kind of ['engine', 'device']) {
    await fs.copyFile(engineSource[kind].file, path.join(staging, 'bin', `anywhere-${kind}.exe`), fs.constants.COPYFILE_EXCL);
  }
  const manifestPath = path.join(staging, nativeEngineManifestName);
  await fs.writeFile(manifestPath, JSON.stringify(releaseEngineManifest(engineSource), null, 2) + '\n', { flag: 'wx' });
  const nativeOptions = { platform: 'win32', arch: 'x64', requireLocalPairing: true };
  const native = await readNativeEngineArtifacts(manifestPath, nativeOptions);
  assertSameLocalPairing(native.expectedProtocol, expectedProtocol, 'Windows binaries differ from the declared Device protocol');
  if(await sha(electronZip)!==expectedElectronSha.toLowerCase())throw new Error('Official Electron archive checksum mismatch');
  run(path.join(process.env.SystemRoot||process.env.SYSTEMROOT,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(desktop,'scripts/generate-windows-icon.ps1')]);
  for(const directory of [path.join(root,'backend'),path.join(root,'frontend'),desktop])npm(['run','build'],directory);
  const identityPackages = await packProductIdentity(root, temporary);
  const appDir = path.join(temporary, 'app');
  await fs.mkdir(appDir);
  const manifest = await readJson(path.join(desktop, 'package.json'));
  await copy(path.join(desktop, 'dist'), path.join(appDir, 'desktop/dist'));
  await copy(path.join(root, 'backend/dist'), path.join(appDir, 'backend/dist'));
  for (const name of ['builtin-skills', 'builtin-subagents']) await copy(path.join(root, 'backend', name), path.join(appDir, 'backend', name));
  await copy(path.join(root, 'frontend/dist'), path.join(appDir, 'frontend/dist'));
  await copy(path.join(root, 'frontend/public/branding/logo_dark.png'), path.join(appDir, 'frontend/public/branding/logo_dark.png'));
  await copy(path.join(root, 'frontend/public/branding/app-icon.png'), path.join(appDir, 'frontend/public/branding/app-icon.png'));
  await copy(path.join(root, 'frontend/public/branding/app-icon.ico'), path.join(appDir, 'frontend/public/branding/app-icon.ico'));
  for (const kind of ['engine', 'device']) {
    const relative = `bin/anywhere-${kind}.exe`;
    if (native.manifest[kind].path !== relative) throw new Error(`Unexpected ${kind} executable path in Windows manifest`);
    await copy(native.files[kind], path.join(appDir, 'engine', relative));
  }
  await copy(manifestPath, path.join(appDir, 'engine', nativeEngineManifestName));

  await installProductionDependencies({ product: root, appDir, packed: identityPackages, npm });
  // The locked better-sqlite3 package ships a Windows x64 Node-API binding.
  // The final package smoke opens the product DB with the packaged Electron executable.
  await fs.access(path.join(appDir, 'backend/node_modules/better-sqlite3/prebuilds/win32-x64.node'));
  // Both desktop and backend import independent copies of the shared identity package.
  const nativeHelper = path.join(temporary, 'windows-private.exe');
  run(process.execPath, [path.join(root, 'shared/local-engine-identity/build-windows-private.mjs'), nativeHelper]);
  for (const installation of [appDir, path.join(appDir, 'backend')]) {
    await fs.copyFile(nativeHelper, path.join(installation, 'node_modules/@anywhere-code/local-engine-identity/windows-private.exe'), fs.constants.COPYFILE_EXCL);
  }
  await readNativeEngineArtifacts(path.join(appDir, 'engine', nativeEngineManifestName), nativeOptions);
  const electronVersion=manifest.devDependencies.electron;
  const electronZipDir=path.join(temporary,'electron-zips');await fs.mkdir(electronZipDir);
  await fs.copyFile(electronZip,path.join(electronZipDir,'electron-v'+electronVersion+'-win32-x64.zip'));
  const installedProtocol = await readPackagedEngineProtocol(appDir, native.expectedProtocol);
  // A release always carries the Rust Device package (preflight refused to start otherwise); only
  // --acceptance-preview may run without it, and then there is no `rustDeviceSource`.
  const stagedRustDevice = rustDeviceSource
    ? await stageRustDeviceArtifact(rustDeviceRuntimeInput, temporary, { expectedProtocol: installedProtocol })
    : undefined;
  const require=createRequire(path.join(desktop,'package.json'));
  const {packager}=await import('@electron/packager');
  const [packed]=await packager({dir:appDir,out:path.join(temporary,'packed'),name:'Anywhere',icon:path.join(root,'frontend/public/branding/app-icon.ico'),win32metadata:{CompanyName:'Anywhere',FileDescription:'Anywhere',ProductName:'Anywhere'},platform:'win32',arch:'x64',electronVersion,electronZipDir,appVersion:manifest.version,asar:false,prune:false,overwrite:false,extraResource:stagedRustDevice ? [path.join(temporary, rustDeviceResourceDirectory)] : []});
  const stamp=new Date().toISOString().replace(/[-:]/g,'').replace(/\..*/,'').replace('T','-');
  const destination=path.join(output,'win-'+stamp);
  await fs.mkdir(destination,{recursive:true});
  const final=path.join(destination,'Anywhere-win32-x64');await fs.cp(packed,final,{recursive:true,errorOnExist:true,force:false});
  const packagedApp = path.join(final, 'resources', 'app');
  const packagedNative = await readNativeEngineArtifacts(path.join(packagedApp, 'engine', nativeEngineManifestName), nativeOptions);
  for (const kind of ['engine', 'device']) {
    if (packagedNative.manifest[kind].sha256 !== native.manifest[kind].sha256) {
      throw new Error(`Packaged ${kind} differs from the staged Rust executable`);
    }
  }
  assertSameLocalPairing(packagedNative.expectedProtocol, expectedProtocol, 'Windows package declares another Device protocol');
  await readPackagedEngineProtocol(packagedApp, packagedNative.expectedProtocol);
  // A release always carries the Rust Device package, so the FINAL resources must actually hold it.
  // `readStagedRustDeviceArtifact` re-verifies the shipped bytes and protocol, so a packager that dropped or
  // altered the resource fails here instead of passing silently. Same final check as the macOS packaging.
  if (rustDeviceSource) {
    const staged = await readStagedRustDeviceArtifact(path.join(final, 'resources'), { verify: true, expectedProtocol: packagedNative.expectedProtocol });
    if (staged.deviceSha256 !== rustDeviceSource.deviceSha256 || staged.digest !== rustDeviceSource.digest) {
      throw new Error('随包 Rust Device 资源与源包不一致：最终内容的 SHA-256 或归档摘要与源清单不同');
    }
    console.log(`→ 随包 Rust Device 资源已核对（device ${staged.deviceSha256}，协议 v${staged.protocol.protocol_version}，本机 IPC v${staged.protocol.local_ipc_version}）`);
  }
  const executable=path.join(final,'Anywhere.exe');
  run(executable,[path.join(desktop,'scripts/check-windows-bundle.cjs'),final],root,{ELECTRON_RUN_AS_NODE:'1'});
  const {build,Platform,Arch}=require('electron-builder');
  await build({publish:'never',projectDir:appDir,prepackaged:final,targets:Platform.WINDOWS.createTarget('nsis',Arch.x64),config:{
    appId:'com.anywhere.code',productName:'Anywhere',electronVersion,npmRebuild:false,compression:'normal',
    directories:{output:destination},win:{icon:path.join(root,'frontend/public/branding/app-icon.ico'),signAndEditExecutable:false,artifactName:'Anywhere-'+manifest.version+'-windows-x64'+(preview?'-acceptance':'')+'-Setup.exe'},
    nsis:{installerIcon:path.join(root,'frontend/public/branding/app-icon.ico'),uninstallerIcon:path.join(root,'frontend/public/branding/app-icon.ico'),oneClick:false,perMachine:false,allowToChangeInstallationDirectory:true,createDesktopShortcut:true,runAfterFinish:false,deleteAppDataOnUninstall:false},
  }});
  const installer=path.join(destination,'Anywhere-'+manifest.version+'-windows-x64'+(preview?'-acceptance':'')+'-Setup.exe');await fs.access(installer);
  const evidence={built_at:new Date().toISOString(),platform:'win32',arch:'x64',preview,unsigned:true,installer,sha256:await sha(installer),bytes:(await fs.stat(installer)).size,
    engine:{package:engineSource.engine.packageName,version:engineSource.engine.version,sha256:engineSource.engine.sha256},
    device:{package:engineSource.device.packageName,version:engineSource.device.version,sha256:engineSource.device.sha256},
    protocol:{protocol_version:expectedProtocol.protocol_version,local_ipc_version:expectedProtocol.local_ipc_version},
    product:{head:execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8',windowsHide:true}).trim()},packaged_smoke:'pass',electron_sha256:expectedElectronSha,
    native_engine_sha256:packagedNative.manifest.engine.sha256,native_device_sha256:packagedNative.manifest.device.sha256};
  await fs.writeFile(path.join(destination,'validation.json'),JSON.stringify(evidence,null,2)+'\n');
  await fs.writeFile(path.join(destination,'SHA256SUMS.txt'),evidence.sha256+'  '+path.basename(installer)+'\n');
  console.log(JSON.stringify({installer,sha256:evidence.sha256,bytes:evidence.bytes,packaged_smoke:evidence.packaged_smoke,preview}));
}catch(error){console.error('Windows packaging failed: '+error.message);process.exitCode=1;}
finally{if(temporary)await fs.rm(temporary,{recursive:true,force:true});}
