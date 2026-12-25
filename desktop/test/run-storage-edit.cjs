// Two real Electron processes share only a new temporary profile; own the Vite fixture server.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {execFile}=require('node:child_process');
const {pathToFileURL} = require('node:url');
(async()=>{
  const frontend=path.resolve(__dirname,'../../frontend');
  const {startBrowserSourceServer}=await import(pathToFileURL(path.join(frontend,'tests/browserSourceServer.mjs')).href);
  const profile=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'anywhere-storage-e2e-'));
  let source;
  const electronRoot=path.resolve(__dirname,'../node_modules/electron');
  const binary=path.join(electronRoot,'dist',fs.readFileSync(path.join(electronRoot,'path.txt'),'utf8').trim());
  try {
    source=await startBrowserSourceServer({port:0});
    for(const phase of ['write','restart']) {
      const env={...process.env,ANYWHERE_TEST_PROFILE:profile,STORAGE_EDIT_PHASE:phase,STORAGE_EDIT_SOURCE_URL:source.origin};
      delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
      await new Promise((resolve,reject)=>execFile(binary,[path.join(__dirname,'storage-edit.electron.cjs')],{env,timeout:60000,maxBuffer:2*1024*1024},(error,stdout,stderr)=>{process.stdout.write(stdout);process.stderr.write(stderr);error?reject(error):resolve();}));
    }
  } finally {
    try { await source?.close(); }
    finally { fs.rmSync(profile,{recursive:true,force:true}); }
  }
})().catch(error=>{console.error('Isolated storage edit E2E failed:',error.message);process.exitCode=1;});
