import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { secureWindowsStorage } from '../src/private-storage';
import { assertWindowsPrivate } from './windows-permission-fixture';

test('Windows private desktop storage establishes real owner-only DACLs without audit privileges',()=>{
  if(process.platform!=='win32'){
    assert.equal(typeof secureWindowsStorage,'function');
    return;
  }
  const root=mkdtempSync(path.join(tmpdir(),'anywhere-private-storage-')),file=path.join(root,'storage.json');
  try{
    writeFileSync(file,'{}');secureWindowsStorage(root,file);
    assertWindowsPrivate([root,file]);
  }finally{rmSync(root,{recursive:true,force:true});}
});
