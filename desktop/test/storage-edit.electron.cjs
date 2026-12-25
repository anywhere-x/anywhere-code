const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {DatabaseSync}=require('node:sqlite');
const {initializeWebStorage,createWebStorage,setupWebStorageIpc}=require('../dist/web-storage');
const {createDraftMedia,setupDraftMediaIpc}=require('../dist/draft-media');
const profile=process.env.ANYWHERE_TEST_PROFILE;
assert.ok(profile&&path.basename(profile).startsWith('anywhere-storage-e2e-'));
const source=process.env.STORAGE_EDIT_SOURCE_URL;
assert.equal(new URL(source).hostname,'127.0.0.1');
const phase=process.env.STORAGE_EDIT_PHASE;
assert.ok(['write','restart'].includes(phase));
app.setName('anywhere-isolated-storage');
for(const key of ['userData','sessionData'])app.setPath(key,profile);
app.setPath('cache',path.join(profile,'cache'));
for(const flag of ['use-mock-keychain','disable-background-networking','disable-component-update','disable-gpu','no-proxy-server'])app.commandLine.appendSwitch(flag);
app.on('window-all-closed',()=>{});
let origin='',win,server,failure='';
const rejected=[];
app.on('session-created',session=>session.webRequest.onBeforeRequest((details,done)=>{
  let allowed=details.url==='about:blank';
  try{allowed||=[source,origin,source.replace(/^http:/,'ws:')].includes(new URL(details.url).origin);}catch{}
  if(!allowed)rejected.push('blocked');
  done({cancel:!allowed});
}));
async function evaluate(code){return win.webContents.executeJavaScript(code);}
async function run(){
  await app.whenReady();
  const file=initializeWebStorage(profile);
  const io={...fs,
    writeFileSync(...args){if(failure==='EACCES'||failure==='ENOSPC')throw Object.assign(new Error('fixture write denied'),{code:failure});return fs.writeFileSync(...args);},
  };
  const storage=createWebStorage(file);
  const blocker=new DatabaseSync(file);
  function setStorageFailure(mode){
    if(blocker.isTransaction)blocker.exec('ROLLBACK');
    for(const operation of ['INSERT','UPDATE','DELETE'])blocker.exec(`DROP TRIGGER IF EXISTS fixture_fail_${operation}`);
    if(mode==='BEGIN_LOCK')blocker.exec('BEGIN IMMEDIATE');
    if(mode==='COMMIT_LOCK')blocker.exec('BEGIN; SELECT * FROM kv;');
    if(mode==='CONSTRAINT')for(const operation of ['INSERT','UPDATE','DELETE'])blocker.exec(`CREATE TRIGGER fixture_fail_${operation} AFTER ${operation} ON kv BEGIN SELECT RAISE(ABORT,'fixture storage mutation denied'); END`);
  }
  const snapshot=()=>blocker.prepare('SELECT key,value FROM kv ORDER BY key').all();
  setupWebStorageIpc(ipcMain,storage);
  setupDraftMediaIpc(ipcMain,createDraftMedia(path.join(profile,'draft-images'),io));
  server=http.createServer((_request,response)=>{response.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});response.end('<div id="host"></div>');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  origin=`http://127.0.0.1:${server.address().port}`;
  win=new BrowserWindow({show:false,webPreferences:{preload:path.resolve(__dirname,'../dist/preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
  await win.loadURL(origin+'/host');
  await evaluate(`(async()=>{
    const {createApp,h}=await import(${JSON.stringify(source+'/node_modules/.vite/deps/vue.js')});
    const {createEditResends}=await import(${JSON.stringify(source+'/src/composables/editResend.ts')});
    const {createSendIntents}=await import(${JSON.stringify(source+'/src/composables/sendIntent.ts')});
    const {appStorage}=await import(${JSON.stringify(source+'/src/utils/appStorage.ts')});
    const scope=await import(${JSON.stringify(source+'/src/utils/userScope.ts')});
    window.fixture={scope,appStorage,createEditResends,createSendIntents,rollbacks:0,posts:[],observations:[],imagePosts:[]};
    fixture.makeStore=()=>createEditResends({storage:appStorage,requestId:()=>'durable-rewind',rollback:async(session_id,checkpointId,request_id)=>{
      if(checkpointId!=='fixture-rewind-checkpoint')throw Error('Unexpected fixture checkpoint');
      fixture.rollbacks++;return {status:'rewound',session_id,request_id};
    },send:fixture.sends.send});
    fixture.sends=createSendIntents({requestId:()=>'durable-chat',create:async()=>({id:'unused'}),images:async(images)=>images.map(({id,name,media_type,data})=>({id,name,media_type,data})),chat:async(_sid,input)=>{
      fixture.imagePosts.push(input.images);
      fixture.posts.push(input.request_id);
      throw Error('fixture accepted response lost');
    },recover:async(session_id,request_id)=>{
      fixture.observations.push([session_id,request_id]);
      return {status:'already_delivered'};
    }});
    fixture.makeIntent=()=>fixture.sends.capture('edit-draft',1,{sessionId:'source',sourceText:'PRIVATE-DURABLE-EDIT\\n[file](file://fixture/a.txt)',content:'PRIVATE-DURABLE-EDIT\\n[file](file://fixture/a.txt)',images:[],selectionVersion:0,workspaceChoiceVersion:0,overrides:{model_id:'fixture-model',thinking:'off'}});
    fixture.edits=fixture.makeStore();
    fixture.app=createApp({setup:()=>()=>h('section',{'aria-label':'Recovery fixture'},fixture.edits.operations.value.map(operation=>h('pre',operation.intent.snapshot.sourceText)))});
    fixture.app.mount('#host');
  })()`);
  assert.equal(await evaluate('fixture.edits.operations.value.length'),0,'unknown owner must not display persisted private text');
  assert.equal(await evaluate('document.body.innerText.includes("PRIVATE-DURABLE-EDIT")'),false);
  await evaluate('fixture.scope.adoptUserScope("fixture-owner")');
  if(phase==='write'){
    for(const mode of ['BEGIN_LOCK','CONSTRAINT','COMMIT_LOCK']){
      setStorageFailure(mode);
      const result=await evaluate(`(async()=>{
        const store=fixture.makeStore();let message='';
        try{store.capture('old-input','edit-draft','source-agent','fixture-rewind-checkpoint',fixture.makeIntent());}catch(error){message=error.message;}
        try{await store.send(store.operations.value[0]);}catch{}
        store.dispose();
        return {message,rollbacks:fixture.rollbacks,posts:fixture.posts.length,ack:window.anywhereDesktop.storageSet('fixture-failed-key','unwritten'),cached:window.anywhereDesktop.storageGet('fixture-failed-key')};
      })()`);
      assert.match(result.message,/无法保存编辑重发草稿/);
      assert.equal(result.rollbacks,0);assert.equal(result.posts,0);
      assert.deepEqual(result.ack,{status:'failed',code:'WRITE_FAILED'});assert.equal(result.cached,null);
      assert.deepEqual(snapshot(),[]);
    }
    setStorageFailure('');
    failure='';
    await evaluate(`fixture.operation=fixture.edits.capture('old-input','edit-draft','source-agent','fixture-rewind-checkpoint',fixture.makeIntent());void 0`);
    const durableBefore=snapshot();
    setStorageFailure('COMMIT_LOCK');
    const blocked=await evaluate(`(async()=>{
      const before=window.anywhereDesktop.storageGet('anywhere.draft.edit-resends');let message='';
      try{await fixture.edits.send(fixture.operation);}catch(error){message=error.message;}
      return {before,after:window.anywhereDesktop.storageGet('anywhere.draft.edit-resends'),message,rollbacks:fixture.rollbacks};
    })()`);
    assert.equal(blocked.before,blocked.after,'identical cached data is not a durable ACK');
    assert.match(blocked.message,/无法保存编辑重发草稿/);assert.equal(blocked.rollbacks,0);
    assert.deepEqual(snapshot(),durableBefore);
    failure='ENOSPC';
    await evaluate(`fixture.operation.intent.snapshot.images=[{id:'durable-image-id',name:'paste.png',media_type:'image/png',data:'data:image/png;base64,AQD/'}];void 0`);
    const imageBlocked=await evaluate(`(async()=>{let message='';try{await fixture.edits.send(fixture.operation);}catch(error){message=error.message;}return {message,rollbacks:fixture.rollbacks,images:fixture.operation.intent.snapshot.images};})()`);
    assert.match(imageBlocked.message,/无法保存图片草稿/);assert.equal(imageBlocked.rollbacks,0);
    assert.equal(imageBlocked.images[0].data,'data:image/png;base64,AQD/');
    failure='';
    setStorageFailure('');
    await evaluate('(async()=>{try{await fixture.edits.send(fixture.operation)}catch{}})()');
    assert.equal(await evaluate('fixture.rollbacks'),1);
    const persisted=storage.get('anywhere.draft.edit-resends');
    assert.equal(JSON.parse(persisted).operations[0].rewound,true);
    assert.equal(JSON.parse(persisted).operations[0].intent.requestId,'durable-chat');
    assert.ok(!persisted.includes('base64')&&!persisted.includes('AQD/'));
    assert.equal(JSON.parse(persisted).operations[0].intent.snapshot.images[0].draftRef.owner,'fixture-owner');
    assert.deepEqual(await evaluate('fixture.imagePosts'),[[{id:'durable-image-id',name:'paste.png',media_type:'image/png',data:'data:image/png;base64,AQD/'}]]);
    console.log('PASS actual Electron/preload/SQLite storage/edit gate: begin/commit lock and constraint failure ACK stop rollback; identical cache cannot fake persistence; successful FULL commit saves full draft and completed rewind phase');
  }else{
    assert.equal(await evaluate('fixture.edits.operations.value.length'),1);
    assert.equal(await evaluate('document.body.innerText.includes("PRIVATE-DURABLE-EDIT")'),true);
    assert.equal(await evaluate('fixture.edits.operations.value[0].rewound'),true);
    assert.equal(await evaluate('fixture.edits.operations.value[0].intent.requestId'),'durable-chat');
    await evaluate('(async()=>{await fixture.edits.send(fixture.edits.operations.value[0])})()');
    assert.equal(await evaluate('fixture.rollbacks'),0);
    assert.deepEqual(await evaluate('fixture.posts'),[]);
    assert.deepEqual(await evaluate('fixture.imagePosts'),[]);
    assert.deepEqual(await evaluate('fixture.observations'),[['source','durable-chat']]);
    assert.equal(storage.get('anywhere.draft.edit-resends'),null);
    console.log('PASS second actual Electron process: unknown owner hides private draft; confirmed owner restores disk draft/IDs/rewind phase; retry skips rewind and durable completion clears recovery');
  }
  assert.deepEqual(rejected,[]);
  blocker.close();storage.close();
  const failedRead=await evaluate(`(()=>{let message='';try{window.anywhereDesktop.storageGet('private-key')}catch(error){message=error.message}return {receipt:window.anywhereDesktop.storageRead('private-key'),message}})()`);
  assert.deepEqual(failedRead.receipt,{status:'failed',code:'READ_FAILED'});
  assert.match(failedRead.message,/READ_FAILED/);
}
async function finish(code){win?.destroy();if(server)await new Promise(resolve=>server.close(resolve));app.exit(code);}
run().then(()=>finish(0),error=>{console.error(error.stack||error);finish(1);});
