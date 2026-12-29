import { expect, it, vi, describe, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { events, checkNest, targets, recent, unsafeWrite, writeSize } from "../../src/nest";
import { addOwnmemHooks, hookCommands, stripOwnmemHooks, seedAgentFolder } from "../../src/install";
import { scanDisk, diskPath, writeSnapshot } from "../../src/localfs";
import { merge3, snapshotHashes } from "../../src/core/merge3";
import { generateDek, dekKey, decryptBlob, encryptBlob } from "../../src/core/crypto";
import { packSnapshot, unpackSnapshot } from "../../src/core/pack";
import { ConflictError } from "../../src/api";
import { saveState, requireState, loadBase, type State } from "../../src/state";
import { runSync } from "../../src/sync";
import type { Snapshot } from "../../src/core/vfs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-hooks-"));
afterAll(() => fs.rmSync(tmp, {recursive:true, force:true}));
const prefix = "/memories/devices/a/";
const p = prefix+"topic.md";
const snap = (text:string):Snapshot => ({files:{[p]:{content:text,mtime:1}},tombstones:{}});
const mock = vi.hoisted(()=>({open:vi.fn()}));
vi.mock("../../src/session.js",()=>({
  openSession: mock.open, persistCookies: async()=>{},
  withAuth: (_:unknown,fn:()=>unknown)=>fn(), uploadWithProof: (_:unknown,fn:()=>unknown)=>fn()
}));

describe.each(["claude","codex"] as const)("%s", tool=>{
  const root=path.join(tmp,tool);
  const file=diskPath(root,p);
  const input=(name:string)=>({cwd:root,tool_input:tool==="claude"?{file_path:name}:{command:"*** Begin Patch\n*** Update File: "+name+"\n*** End Patch"}});
  it("installs all four once and removes only own handlers",()=>{
    const cmd=hookCommands("/node /ownmem.js",tool,"a");
    const old={hooks:{Stop:[{hooks:[{type:"command" as const, command:"nest stop"}]}]}};
    const a=addOwnmemHooks(old,cmd,tool);
    expect(addOwnmemHooks(a,cmd,tool)).toEqual(a);
    expect(stripOwnmemHooks(a)).toEqual(old);
    for(const e of events) expect(a.hooks![e].length).toBe(e==="Stop"?2:1);
  });
  it("recognizes only targeted writes including Codex command",()=>{
    expect(targets(input(file),root)).toEqual([p]);
    expect(targets(input("memories-other/a"),root)).toEqual([]);
    expect(unsafeWrite(root,"b",[p])).toBeTruthy();
    expect(unsafeWrite(root,"a",[p])).toBeFalsy();
  });
  it("runs built hooks against an isolated, offline home",()=>{
    seedAgentFolder(root,"a",tool,"host");
    const config=path.join(root,"config");
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config,"state.json"),JSON.stringify({root,server:"http://127.0.0.1:1",email:"test@invalid",agents:{},baseVersion:0}));
    const run=(kind:string,payload:object)=>spawnSync(process.execPath,["dist/cli.js","hook",kind,"--agent","a","--tool",tool],{
      input:JSON.stringify(payload),encoding:"utf8",env:{...process.env,HOME:root,OWNMEM_CONFIG_DIR:config,OWNMEM_SECRET_STORE:"file",CODEX_HOME:root}});
    expect(run("pre-write",input("src/test.ts")).status).toBe(0);
    expect(run("pre-write",input("memories/shared/rules.md")).status).toBe(2);
    expect(run("pre-write",input(file)).status).toBe(2);
    expect(run("post-write",input(file)).stderr).toContain("sync skipped");
    fs.writeFileSync(file,"local");
    expect(JSON.parse(run("session-start",{}).stdout).hookSpecificOutput.additionalContext).toContain("Recent edits");
    const stop=run("stop",{});
    expect(stop.stderr).toContain("front matter");
    if(tool==="claude") expect(JSON.parse(stop.stdout).decision).toBe("block");
    expect(run("stop",{stop_hook_active:true}).stdout).toBe("");
  });
});

it("checks wiki links, budgets and a seeded clean folder",()=>{
  const root=path.join(tmp,"layout");
  const dir=seedAgentFolder(root,"a","codex","host");
  expect(checkNest(scanDisk(root),"a")).toEqual([]);
  fs.writeFileSync(path.join(dir,"memory.md"),"[topic](topic.md)");
  fs.writeFileSync(diskPath(root,p),"---\ndescription: Topic\n---\nBody");
  expect(checkNest(scanDisk(root),"a")).toEqual([]);
  fs.writeFileSync(diskPath(root,p),"[bad](missing.md)\n"+"x\n".repeat(301));
  fs.writeFileSync(path.join(dir,"resident.md"),"中".repeat(1500));
  const errors=checkNest(scanDisk(root),"a").join("\n");
  for (const s of ["missing","split","description","4096"]) expect(errors).toContain(s);
});
it("limits the digest to six recent paths without writing another synced file",()=>{
  const files=new Map(Array.from({length:10},(_,i)=>[prefix+i+".md",{content:"private body",mtimeMs:Date.now()-i}]));
  const out=recent(files);
  expect(out.split("\n- ")).toHaveLength(7);
  expect(out).not.toContain("private body");
  expect(recent(files,Date.now()+8*86400000)).toBe("");
});
it("measures bytes for writes and patch additions, checks move destinations",()=>{
  const big="中".repeat(180000);
  expect(writeSize({tool_input:{content:big}},tmp,[p])).toBeTruthy();
  expect(writeSize({tool_input:{command:"*** Add File: x.md\n+"+big}},tmp,[p])).toBeTruthy();
  const patch="*** Update File: memories/devices/a/a.md\n*** Move to: memories/shared/a.md";
  expect(unsafeWrite(tmp,"a",targets({cwd:tmp,tool_input:{command:patch}},tmp))).toBeTruthy();
});
it("keeps every distinct same-minute conflict and reuses a published copy on retry",()=>{
  const base=snapshotHashes(snap("old"));
  let remote=snap("server");
  for(let i=0;i<40;i++){
    const local=snap("local"+i);
    remote=merge3(local,remote,base,"mac",1000).merged;
    remote=merge3(local,remote,base,"mac",70000).merged;
  }
  expect(new Set(Object.values(remote.files).map(f=>f.content)).size).toBe(41);
  expect(Object.keys(remote.files)).toHaveLength(41);
});
it("does not overwrite an earlier on-disk conflict copy",()=>{
  const root=path.join(tmp,"race");
  seedAgentFolder(root,"a","codex","host");
  const file=diskPath(root,p);
  fs.writeFileSync(file,"first");
  const scan=scanDisk(root);
  fs.writeFileSync(file,"second");
  fs.writeFileSync(file+".copy","prior");
  const rep=writeSnapshot(root,snap("remote"),scan,p=>p+".copy");
  expect(fs.readFileSync(file+".copy","utf8")).toBe("prior");
  expect(fs.readFileSync(diskPath(root,rep.deferred[0].copyPath),"utf8")).toBe("remote");
});
it("retries a 409, coalesces pushes, flushes on Stop, and leaves the base intact on failure",async()=>{
  const key=await dekKey(generateDek());
  const root=path.join(tmp,"sync");
  process.env.OWNMEM_CONFIG_DIR=path.join(root,"config");
  fs.mkdirSync(path.dirname(diskPath(root,p)),{recursive:true});
  saveState({root,device:"mac",baseVersion:0,agents:{}} as State);
  let version=0, uploads=0, fail=false;
  let blob=await encryptBlob(key,packSnapshot(snap("server")));
  const client={getVersion:async()=>version, download:async()=>blob,
    upload:async(data:Uint8Array,v:number)=>{
      if(fail)throw Error("offline");
      if(!uploads++){version++;throw new ConflictError(version);}
      expect(v).toBe(version);
      blob=data;
      return {version:++version,sizeBytes:data.length,quotaBytes:1<<20};
    }};
  mock.open.mockImplementation(async(state:State)=>({state,client,dek:key}));
  const file=diskPath(root,p);
  fs.writeFileSync(file,"agent");
  const r=await runSync("sync",{postHook:true,now:()=>10000});
  expect(r.conflicts).toHaveLength(1);
  expect(uploads).toBe(2);
  fs.writeFileSync(file,"edited");
  expect((await runSync("sync",{postHook:true,now:()=>10500})).dirty).toBe(true);
  expect(uploads).toBe(2);
  await runSync("sync");
  expect(unpackSnapshot(await decryptBlob(key,blob)).files[p].content).toBe("edited");
  const before=loadBase(),v=requireState().baseVersion;
  fs.writeFileSync(file,"unsent");
  blob=await encryptBlob(key,packSnapshot(snap("other device")));
  version++;fail=true;
  await expect(runSync("sync")).rejects.toThrow("offline");
  expect(requireState().baseVersion).toBe(v);
  expect(loadBase()).toEqual(before);
  expect(fs.readFileSync(file,"utf8")).toBe("unsent");
});

it("converges after three offline mirrors edit a shared path and distinct paths",async()=>{
  const key=await dekKey(generateDek());
  let version=1;
  let blob=await encryptBlob(key,packSnapshot(snap("baseline")));
  const client={getVersion:async()=>version,download:async()=>blob,upload:async(data:Uint8Array,v:number)=>{
    if(v!==version) throw new ConflictError(version);
    blob=data;
    return {version:++version,sizeBytes:data.length,quotaBytes:1<<20};
  }};
  mock.open.mockImplementation(async(state:State)=>({state,client,dek:key}));
  const devices=["mac","win","linux"];
  const select=(device:string)=>{
    const root=path.join(tmp,"mirror",device);
    process.env.OWNMEM_CONFIG_DIR=path.join(root,"config");
    return root;
  };
  for(const device of devices) {
    const root=select(device);
    saveState({root,device,baseVersion:0,agents:{}} as State);
    await runSync("pull");
    fs.writeFileSync(diskPath(root,p),device);
    fs.writeFileSync(diskPath(root,prefix+device+".md"),"private-"+device);
  }
  for(const device of devices) {select(device);await runSync("sync");}
  const latest=version;
  for(const device of [...devices].reverse()) {
    const root=select(device);
    await runSync("sync");
    const files=[...scanDisk(root).files.values()].map(f=>f.content);
    expect(files.sort()).toEqual([...devices,...devices.map(d=>"private-"+d)].sort());
    expect(requireState().baseVersion).toBe(latest);
  }
  expect(version).toBe(latest);
});

it("deduplicates replayed conflicts across devices, never across different paths",()=>{
  const base=snapshotHashes(snap("initial"));
  const first=merge3(snap("B"),snap("A"),base,"cli-dev1-ab12",1000);
  const sibling=first.conflicts[0].copyPath;
  const replay=merge3(snap("B"),first.merged,base,"cli-dev2-3456",70000);
  expect(replay.conflicts[0].copyPath).toBe(sibling);
  expect(replay.localWins).toEqual([]);
  expect(Object.keys(replay.merged.files)).toHaveLength(2);
  const unrelated=snap("A");
  unrelated.files[sibling.replace("topic.","different.")]=first.merged.files[sibling];
  unrelated.files[sibling.replace(".md",".txt")]=first.merged.files[sibling];
  const result=merge3(snap("B"),unrelated,base,"mac",2000);
  expect(result.localWins).toHaveLength(1);
  expect(Object.keys(result.merged.files)).toHaveLength(4);
});

it("retains a local edit if its earlier conflict sibling was edited or deleted locally",()=>{
  const base=snapshotHashes(snap("before"));
  const first=merge3(snap("B"),snap("A"),base,"win",123);
  const sibling=first.conflicts[0].copyPath;
  for(const mode of ["changed","deleted"]){
    const local=snap("B");
    if(mode==="changed")local.files[sibling]={content:"changed",mtime:20};
    else local.tombstones[sibling]=30;
    const r=merge3(local,first.merged,{...base,[sibling]:snapshotHashes(first.merged)[sibling]},"mac",234);
    expect(Object.values(r.merged.files).map(f=>f.content)).toContain("B");
  }
});

it("prevents overlapping writes on the same mirror without blocking distinct paths",async()=>{
  const {reservations}=await import("../../src/leases");
  const root=path.join(tmp,"reserve");
  process.env.OWNMEM_CONFIG_DIR=path.join(root,"cfg");
  const pre={phase:"pre" as const,owner:"one",paths:[p]};
  reservations(root,pre,10).reserve(11);
  expect(()=>reservations(root,{...pre,owner:"two"},12)).toThrow(/in progress/);
  expect(()=>reservations(root,{...pre,paths:[p.toUpperCase()]},12)).toThrow();
  expect(()=>reservations(root,{...pre,paths:[prefix+"new.md"]},12)).not.toThrow();
  expect(reservations(root,{...pre,phase:"post",owner:"other"},13).held(p)).toBe(true);
  expect(reservations(root,{...pre,phase:"post"},14).held(p)).toBe(false);
  reservations(root,pre,20).reserve(21);
  expect(reservations(root,undefined,90022).any()).toBe(false);
});

it("replays original edits after a competing upload and verifies local and cloud state",async()=>{
  const {pendingSync}=await import("../../src/sync");
  const key=await dekKey(generateDek()), root=path.join(tmp,"rebase");
  process.env.OWNMEM_CONFIG_DIR=path.join(root,"cfg");
  fs.mkdirSync(path.dirname(diskPath(root,p)),{recursive:true});
  const file=diskPath(root,p);
  fs.writeFileSync(file,"B");
  saveState({root,device:"mac",baseVersion:0,agents:{}} as State);
  let version=1, uploads=0;
  let blob=await encryptBlob(key,packSnapshot(snap("A")));
  const client={getVersion:async()=>version,download:async()=>blob,
    upload:async()=>{
      uploads++;
      const other=merge3(snap("B"),snap("A"),{},"linux",123).merged;
      blob=await encryptBlob(key,packSnapshot(other));
      throw new ConflictError(++version);
    }};
  mock.open.mockImplementation(async(state:State)=>({state,client,dek:key}));
  expect(await pendingSync()).toBe(true);
  const result=await runSync("sync",{verify:true});
  expect(uploads).toBe(1);
  expect(result.conflicts).toHaveLength(1);
  expect(result.conflicts[0].copyPath).toContain("linux");
  expect(result.sizeBytes).toBe(blob.length);
  expect(scanDisk(root).files.size).toBe(2);
  expect(await pendingSync()).toBe(false);
  fs.writeFileSync(file,"x".repeat(524289));
  expect(await pendingSync()).toBe(true);
  await expect(runSync("sync",{verify:true})).rejects.toThrow("not confirmed");
  fs.writeFileSync(file,"A");
  const pre={phase:"pre" as const,owner:"session",paths:[p]};
  await runSync("pull",{event:pre});
  await expect(runSync("sync",{verify:true})).rejects.toThrow("still in progress");
  await runSync("sync",{event:{...pre,phase:"post"}});
  let reads=0;
  client.getVersion=async()=>version+reads++;
  await expect(runSync("sync",{verify:true})).rejects.toThrow("not confirmed");
});
