import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute=promisify(execFile);

/** Build-time npm identity comes from the npm producer, never cmd.exe source strings. */
export function npmInvocation(args,{platform=process.platform,env=process.env}={}){
  if(platform!=='win32')return{file:'npm',args:[...args]};
  const host=Object.fromEntries(Object.entries(env).map(([name,value])=>[name.toUpperCase(),value]));
  let cli=host.NPM_EXECPATH,node=host.NPM_NODE_EXECPATH;
  if(!cli&&!node){
    for(const directory of (host.PATH||'').split(';')){
      const manifest=path.join(directory,'node_modules/npm/package.json');
      if(!fs.existsSync(path.join(directory,'npm.cmd')))continue;
      if(!fs.existsSync(manifest))throw new Error('npm CLI producer metadata is unavailable; invoke through npm run');
      const declaration=JSON.parse(fs.readFileSync(manifest,'utf8'));
      if(declaration.name!=='npm'||declaration.bin?.npm!=='bin/npm-cli.js')throw new Error('Invalid npm CLI declaration');
      cli=path.join(path.dirname(manifest),declaration.bin.npm);node=process.execPath;break;
    }
  }
  if(!cli||!node||!path.isAbsolute(cli)||!path.isAbsolute(node)||!fs.existsSync(cli)||!fs.existsSync(node))throw new Error('npm CLI and Node paths must be explicitly declared existing absolute files');
  return{file:node,args:[cli,...args]};
}

export function runNpm(args,options={}){
  const invocation=npmInvocation(args);
  return execute(invocation.file,invocation.args,options);
}
