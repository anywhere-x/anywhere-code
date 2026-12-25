import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: string;
const manifest = (label: string) => `---\nname: sample\ndescription: ${label}\n---\n${label} body.\n`;
function zip(entries: Array<{ name: string; content?: string; size?: number; mode?: number }>): Buffer {
  const local: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name), data = Buffer.from(entry.content ?? "");
    let crc = 0xffffffff;
    for (const value of data) { crc ^= value; for (let bit=0; bit<8; bit++) crc=(crc>>>1)^((crc&1)?0xedb88320:0); }
    crc = (crc ^ 0xffffffff) >>> 0;
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20,4); header.writeUInt32LE(crc,14); header.writeUInt32LE(data.length,18); header.writeUInt32LE(entry.size ?? data.length,22); header.writeUInt16LE(name.length,26);
    local.push(header,name,data);
    const directory = Buffer.alloc(46); directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(0x0314,4); directory.writeUInt16LE(20,6); directory.writeUInt32LE(crc,16); directory.writeUInt32LE(data.length,20); directory.writeUInt32LE(entry.size ?? data.length,24); directory.writeUInt16LE(name.length,28); directory.writeUInt32LE(((entry.mode ?? 0o100600)<<16)>>>0,38); directory.writeUInt32LE(offset,42);
    central.push(directory,name); offset += header.length+name.length+data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length,8); end.writeUInt16LE(entries.length,10); end.writeUInt32LE(directory.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,directory,end]);
}
function tree(directory: string): Record<string,string> {
  const files: Record<string,string> = {};
  for (const entry of fs.readdirSync(directory, {recursive:true})) {
    const file = path.join(directory,String(entry)); if (fs.statSync(file).isFile()) files[String(entry)] = fs.readFileSync(file).toString("base64");
  }
  return files;
}
beforeEach(() => { root=fs.mkdtempSync(path.join(os.tmpdir(),"anywhere-skill-upload-")); vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT",root); vi.stubEnv("ANYWHERE_GLOBAL_HOME",root); vi.resetModules(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.resetModules(); fs.rmSync(root,{recursive:true,force:true}); });

it.each([
  ["broken zip", () => Buffer.from("PK-this-is-not-a-zip")],
    ["traversal", () => zip([{name:"SKILL.md",content:manifest("attempted replace")},{name:"../escape.md",content:"escape"}])],
  ["absolute path", () => zip([{name:"/escape.md",content:"escape"}])],
  ["symlink", () => zip([{name:"linked",content:"/private",mode:0o120777}])],
  ["entry limit", () => zip(Array.from({length:10001},(_,index)=>({name:`file${index}`})))],
  ["size limit", () => zip([{name:"large",content:"x",size:512*1024*1024+1}])],
  ["missing manifest", () => zip([{name:"README.md",content:"no skill"}])],
  ["invalid manifest", () => zip([{name:"SKILL.md",content:"---\nname: sample\ndescription: []\n---\ninvalid"}])],
] as const)("%s replacement preserves every original file and cleans staging", async (_label, content) => {
  const {uploadSkill}=await import("./skills-service");
    await uploadSkill("sample",Buffer.from(manifest("original")),"sample.md");
  fs.writeFileSync(path.join(root,"skills/sample/keep.txt"),"keep");
  const original=tree(path.join(root,"skills/sample"));
  await expect(uploadSkill("sample",content(),"replacement.zip")).rejects.toThrow();
  expect(tree(path.join(root,"skills/sample"))).toEqual(original);
  expect(fs.readdirSync(path.join(root,"skills"))).toEqual(["sample"]);
  expect(fs.readdirSync(root)).toEqual(["skills"]);
});
it("invalid markdown does not replace an installed skill",async()=>{
    const {uploadSkill}=await import("./skills-service");await uploadSkill("sample",Buffer.from(manifest("original")),"sample.md");
  const original=tree(path.join(root,"skills/sample"));
  await expect(uploadSkill("sample",Buffer.from("# no frontmatter"),"bad.md")).rejects.toThrow(/SKILL/);
  expect(tree(path.join(root,"skills/sample"))).toEqual(original);expect(fs.readdirSync(root)).toEqual(["skills"]);
});
it("installation rename failure restores the original; a later valid package replaces it wholly",async()=>{
    const {uploadSkill}=await import("./skills-service");await uploadSkill("sample",Buffer.from(manifest("original")),"sample.md");
  fs.writeFileSync(path.join(root,"skills/sample/stale.txt"),"old"); const original=tree(path.join(root,"skills/sample"));
  const rename=fs.renameSync; let installFailed=false;
  const failure=vi.spyOn(fs,"renameSync").mockImplementation((source,target)=>{if(String(target)===path.join(root,"skills/sample")&&!installFailed){installFailed=true;throw new Error("fixture install failure");}return rename(source,target);});
    await expect(uploadSkill("sample",zip([{name:"folder/SKILL.md",content:manifest("new content")},{name:"folder/new.txt",content:"new"}]),"new.zip")).rejects.toThrow("fixture install failure");
  failure.mockRestore();expect(tree(path.join(root,"skills/sample"))).toEqual(original);expect(fs.readdirSync(root)).toEqual(["skills"]);
    const item=await uploadSkill("sample",zip([{name:"folder/SKILL.md",content:manifest("new content")},{name:"folder/new.txt",content:"new"}]),"new.zip");
    expect(item.description).toBe("new content");expect(fs.readdirSync(item.location.path).sort()).toEqual([".meta.json","SKILL.md","new.txt"]);expect(fs.readFileSync(path.join(item.location.path,"new.txt"),"utf8")).toBe("new");expect(fs.readdirSync(root)).toEqual(["skills"]);
});
it("concurrent same-name uploads publish one complete package, never a mixed directory",async()=>{
    const {uploadSkill}=await import("./skills-service");await uploadSkill("sample",Buffer.from(manifest("original")),"sample.md");
  await Promise.all([uploadSkill("sample",zip([{name:"SKILL.md",content:manifest("A")},{name:"a.txt",content:"a"}]),"a.zip"),uploadSkill("sample",zip([{name:"SKILL.md",content:manifest("B")},{name:"b.txt",content:"b"}]),"b.zip")]);
  const installed=fs.readFileSync(path.join(root,"skills/sample/SKILL.md"),"utf8");const winner=installed===manifest("A")?"a":"b";
  expect(installed).toBe(manifest(winner.toUpperCase()));expect(fs.readdirSync(path.join(root,"skills/sample")).sort()).toEqual([".meta.json","SKILL.md",`${winner}.txt`]);expect(fs.readdirSync(root)).toEqual(["skills"]);
});
