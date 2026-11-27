import assert from "node:assert/strict";
import net from "node:net";
import readline from "node:readline";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, chmodSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli=fileURLToPath(new URL("../bin/lucid.mjs",import.meta.url));
const fixture=fileURLToPath(new URL("./fixtures/pocket_agent.mjs",import.meta.url));

async function client(port, cfg) {
  const socket=net.createConnection({host:"127.0.0.1",port});
  const reader=readline.createInterface({input:socket});
  const rows=reader[Symbol.asyncIterator]();
  await once(socket,"connect");
  const push=(value)=>socket.write(JSON.stringify(value)+"\n");
  const take=async (f) => {
    for (;;) {
      const row=await rows.next();
      assert.equal(row.done,false,"stream closed before expected event");
      const value=JSON.parse(row.value);
      if(f(value)) return value;
    }
  };
  push({op:"hello",version:1,...cfg});
  return {socket,push,take};
}

test("Lucid CLI → ACP stdio, TCP authentication, reconnect replay, per-turn approvals and images",
    {timeout:15000},async(t) => {
  const directory=mkdtempSync(path.join(tmpdir(),"lucid-pocket-"));
  chmodSync(directory,0o700);
  const tokenFile=path.join(directory,"token");
  const command=`"${process.execPath}" "${fixture}"`;
  const p=spawn(process.execPath,[cli,"pocket","--port","0","--token-file",tokenFile,"--cmd",command],{cwd:directory});
  t.after(async()=>{p.kill(); if(p.exitCode==null && !p.signalCode) await once(p,"exit"); rmSync(directory,{recursive:true,force:true});});
  const [ready]=await once(p.stdout,"data");
  const port=Number(String(ready).match(/127\.0\.0\.1:(\d+)/)?.[1]);
  assert.ok(port>0);
  const token=readFileSync(tokenFile,"utf8").trim();
  assert.equal(statSync(tokenFile).mode & 0o777,0o600);
  const wrong=await client(port,{token:"0".repeat(64)});
  assert.equal((await wrong.take(x=>x.type==="error")).error,"authentication_failed");
  wrong.socket.destroy();
  const first=await client(port,{token});
  t.after(()=>first.socket.destroy());
  const hello=await first.take(x=>x.type==="hello");
  const instance=hello.instance;
  await first.take(x=>x.type==="synced");
  first.push({op:"prompt",id:"first",instance,text:"Read a harmless fixture"});
  assert.equal((await first.take(x=>x.type==="ack")).ok,true);
  const permission=await first.take(x=>x.type==="permission");
  assert.deepEqual(permission.options.map(x=>x.id),["yes","no"]);
  first.socket.destroy();

  const next=await client(port,{token,instance,after:permission.seq});
  t.after(()=>next.socket.destroy());
  const resumed=await next.take(x=>x.type==="hello");
  assert.equal(resumed.reset,false);
  assert.equal(resumed.pending[0].permissionId,permission.permissionId);
  await next.take(x=>x.type==="synced");
  next.push({op:"prompt",id:"first",instance,text:"Read a harmless fixture"});
  assert.equal((await next.take(x=>x.type==="ack")).ok,true);
  next.push({op:"permission",id:"bad",instance,permissionId:permission.permissionId,optionId:"always"});
  assert.equal((await next.take(x=>x.type==="ack")).error,"invalid_option");
  next.push({op:"permission",id:"good",instance,permissionId:permission.permissionId,optionId:"yes"});
  assert.equal((await next.take(x=>x.type==="ack")).ok,true);
  assert.match((await next.take(x=>x.type==="text")).text,/Decision: yes.*Which fixture/);
  assert.equal((await next.take(x=>x.type==="image")).mimeType,"image/png");
  await next.take(x=>x.type==="done");
  next.push({op:"permission",id:"repeat",instance,permissionId:permission.permissionId,optionId:"yes"});
  assert.equal((await next.take(x=>x.type==="ack")).error,"permission_closed");
  next.push({op:"prompt",id:"answer",instance,text:"Fixture B"});
  assert.equal((await next.take(x=>x.type==="ack")).ok,true);
  assert.match((await next.take(x=>x.type==="text")).text,/turn 2: Fixture B/);
  await next.take(x=>x.type==="done");
});
