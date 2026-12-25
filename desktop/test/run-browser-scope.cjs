// Own the standard isolated browser source service, Electron child and throwaway profile.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {execFile} = require('node:child_process');
const {pathToFileURL} = require('node:url');
(async()=>{
 const frontend=path.resolve(__dirname,'../../frontend');
 const {startBrowserSourceServer}=await import(pathToFileURL(path.join(frontend,'tests/browserSourceServer.mjs')).href);
 const source=await startBrowserSourceServer({port:0});
 const profile=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'anywhere-electron-e2e-'));
 try {
  const env={...process.env,ANYWHERE_TEST_PROFILE:profile,BROWSER_SCOPE_SOURCE_URL:source.origin};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
  const electronRoot=path.resolve(__dirname,'../node_modules/electron');
  const binary=path.join(electronRoot,'dist',fs.readFileSync(path.join(electronRoot,'path.txt'),'utf8').trim());
  await new Promise((resolve,reject)=>{
   const child=execFile(binary,[path.join(__dirname,'browser-scope.electron.cjs')],{env,timeout:60000,maxBuffer:4*1024*1024},error=>error?reject(error):resolve());
   child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);
  });
 } finally {
  try { await source.close(); }
  finally { fs.rmSync(profile,{recursive:true,force:true}); }
 }
})().catch(error=>{console.error('Isolated browser scope E2E failed:',error.message);process.exitCode=1});
