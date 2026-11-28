import assert from "node:assert/strict";
import net from "node:net";
import readline from "node:readline";
import { once, EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, existsSync, lstatSync, chmodSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { privatePocketSocketPath } from "../src/acp/pocket_socket.mjs";
import { PocketBridge } from "../src/acp/pocket_bridge.mjs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionHost } from "../src/acp/host.mjs";
import { parseCliArgs } from "../src/config.mjs";
const cli=fileURLToPath(new URL("../bin/lucid.mjs",import.meta.url));
const fixture=fileURLToPath(new URL("./fixtures/pocket_agent.mjs",import.meta.url));

test("normal Lucid launch flags opt in to a new hosted session without bypass",()=>{
  assert.equal(parseCliArgs(["--pocket-port","8788","--pocket-token-file","token"]).pocket.port,8788);
  assert.throws(()=>parseCliArgs(["--direct","--pocket-port","8788","--pocket-token-file","token"]));
  assert.throws(()=>parseCliArgs(["--bypass","--pocket-port","8788","--pocket-token-file","token"]));
  assert.equal(parseCliArgs(["--pocket-socket","chat.sock"]).pocket.socketPath,path.resolve("chat.sock"));
  for (const extras of [["--direct"],["--bypass"],["--resume"],["--pocket-port","8788"],["--pocket-token-file","token"]]) {
    assert.throws(()=>parseCliArgs(["--pocket-socket","chat.sock",...extras]));
  }
  assert.throws(()=>parseCliArgs(["--pocket-socket"]));
});

for (const unix of [false,true]) test(`one SessionHost shares prompts and permissions over ${unix?"Unix socket":"legacy TCP"}`,{
  timeout:20000, skip:unix && process.platform==="win32"
},async (t)=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lucid-shared-"));
  const tokenFile=path.join(dir,"token");
  const hostId="shared-smoke";
  const socketPath=path.join(dir,"h.sock");
  const pocketSocket=path.join(dir,"pocket.sock");
  let port;
  if (!unix) {
    const portServer=net.createServer().listen(0,"127.0.0.1");
    await once(portServer,"listening");
    port=portServer.address().port;
    await new Promise(resolve=>portServer.close(resolve));
  }
  const launchSpec={name:"Mock ACP",command:process.execPath,args:[fixture]};
  // Exercise the real SessionHost dispatcher with an in-process imitation of
  // the TUI's Unix socket. TCP, ACP stdio and the Android connector are separate.
  const host=new SessionHost({hostId,socketPath,bgDir:dir,cwd:dir,launchSpec,pocket:unix?{socketPath:pocketSocket}:{port,tokenFile}});
  const tui = new EventEmitter();
  let requestId=0;
  host.activeSocket={destroyed:false,write(line){
    const message=JSON.parse(line);
    tui.emit(message.type,message);
  }};
  tui.request=async function (op,body) {
    const id=++requestId;
    const reply=new Promise((resolve,reject)=>{
      const cb=msg=>{
        if(msg.id!==id)return;
        tui.off("response",cb);
        if(msg.error)reject(Error(msg.error));else resolve(msg.result);
      };
      tui.on("response",cb);
    });
    await host.handleClientMessage(host.activeSocket,JSON.stringify({id,op,...body}));
    return reply;
  };
  tui.createSession=(cwd)=>tui.request("createSession",{cwd});
  tui.sendPrompt=(sessionId,blocks,meta)=>tui.request("sendPrompt",{sessionId,blocks,meta});
  host.bindAcpEvents(host.acp);
  t.after(async()=>{
    host.shuttingDown=true;
    host.cancelAllPendingPermissions();
    await host.closePocket();
    await host.acp.stop(host.sessionId);
    rmSync(dir,{recursive:true,force:true});
  });
  process.env.HERDR_PANE_ID="w1:p2";
  host.initResult=await host.acp.start();
  await host.startPocket();
  const session=(await tui.createSession(dir)).sessionId;
  const token=unix?undefined:readFileSync(tokenFile,"utf8").trim();
  async function describe() {
    const child=spawn(process.execPath,[cli,"pocket-ssh","--socket",pocketSocket,"--describe"]);
    let stdout="";
    child.stdout.on("data",chunk=>{stdout+=chunk});
    assert.equal((await once(child,"close"))[0],0);
    return JSON.parse(stdout);
  }
  if (unix) {
    assert.equal(lstatSync(pocketSocket).mode & 0o777,0o600);
    assert.equal(readdirSync(dir).some(x=>x==="token" || x.endsWith(".session")),false);
    assert.deepEqual(await describe(),{version:1,paneId:"w1:p2",label:"Mock ACP"});
    const rival=new PocketBridge(null,null,undefined,host,pocketSocket);
    await assert.rejects(rival.listen(),{code:"EADDRINUSE"});
    await rival.close();
    assert.deepEqual(await describe(),{version:1,paneId:"w1:p2",label:"Mock ACP"});
  } else assert.deepEqual(JSON.parse(readFileSync(tokenFile+".session","utf8")),{paneId:"w1:p2",label:"Mock ACP"});
  async function phone(after,instance) {
    const socket=unix?spawn(process.execPath,[cli,"pocket-ssh","--socket",pocketSocket,"--pane","w1:p2"])
      :net.createConnection({host:"127.0.0.1",port});
    const lines=readline.createInterface({input:unix?socket.stdout:socket})[Symbol.asyncIterator]();
    if (!unix) await once(socket,"connect");
    const send=msg=>(unix?socket.stdin:socket).write(JSON.stringify(msg)+"\n");
    send({op:"hello",version:1,token,instance,after});
    const take=async pred=>{
      for(;;){const line=await lines.next();assert.equal(line.done,false);const v=JSON.parse(line.value);if(pred(v))return v;}
    };
    const hello=await take(x=>x.type==="hello");
    await take(x=>x.type==="synced");
    return {close:()=>unix?socket.stdin.end():socket.destroy(),send,take,hello};
  }
  const first=await phone();
  t.after(()=>first.close());
  if (unix) {
    assert.deepEqual(await describe(),{version:1,paneId:"w1:p2",label:"Mock ACP"});
    const wrong=spawn(process.execPath,[cli,"pocket-ssh","--socket",pocketSocket,"--pane","w1:p3"]);
    const exited=once(wrong,"close");
    let reply="";
    wrong.stdout.on("data",chunk=>{reply+=chunk});
    wrong.stdin.write('{"op":"hello","version":1}\n');
    await exited;
    assert.deepEqual(JSON.parse(reply),{type:"error",error:"authentication_failed"});
  }
  const p1=once(tui,"permissionRequest");
  await tui.sendPrompt(session,[{type:"text",text:"TUI prompt"}],{text:"TUI prompt"});
  assert.equal((await first.take(x=>x.type==="user")).text,"TUI prompt");
  const approval=await first.take(x=>x.type==="permission");
  const [handle]=await p1;
  assert.equal(handle.permId,approval.permissionId);
  const instance=first.hello.instance;
  first.send({op:"prompt",id:"busy",instance,text:"must not run"});
  assert.equal((await first.take(x=>x.type==="ack")).error,"turn_running");
  first.close();
  const second=await phone(approval.seq,instance);
  t.after(()=>second.close());
  assert.equal(second.hello.pending[0].permissionId,approval.permissionId);
  const resolved=once(tui,"permissionResolved");
  const done=once(tui,"promptDone");
  second.send({op:"permission",id:"approve",permissionId:approval.permissionId,optionId:"yes",instance});
  assert.equal((await second.take(x=>x.type==="ack")).ok,true);
  assert.equal((await resolved)[0].permId,approval.permissionId);
  assert.equal((await tui.request("permissionResponse",{permId:approval.permissionId,optionId:"no"})).ok,false);
  assert.match((await second.take(x=>x.type==="text")).text,/Decision: yes/);
  await done;
  await second.take(x=>x.type==="done");
  const fromPocket=once(tui,"pocketPrompt");
  const done2=once(tui,"promptDone");
  second.send({op:"prompt",id:"phone",instance,text:"Pocket prompt"});
  assert.equal((await second.take(x=>x.type==="ack")).ok,true);
  assert.equal((await fromPocket)[0].text,"Pocket prompt");
  assert.match((await second.take(x=>x.type==="text")).text,/turn 2: Pocket prompt/);
  await done2;
  await host.closePocket();
  assert.equal(existsSync(tokenFile),false);
  if (unix) assert.equal(existsSync(pocketSocket),false);
  const unplugged=unix?net.createConnection(pocketSocket):net.createConnection({host:"127.0.0.1",port});
  const [err]=await once(unplugged,"error");
  assert.equal(err.code,unix?"ENOENT":"ECONNREFUSED");
});


test("Unix Pocket rejects permissive directories, symlinks and non-sockets",{skip:process.platform==="win32"},(t)=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lucid-protect-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const sock=path.join(dir,"pocket.sock");
  chmodSync(dir,0o755);
  assert.throws(()=>privatePocketSocketPath(sock),/private/);
  chmodSync(dir,0o700);
  writeFileSync(sock,"not a socket",{mode:0o600});
  assert.throws(()=>privatePocketSocketPath(sock,{existing:true}),/Unsafe/);
  const alias=path.join(dir,"alias");
  symlinkSync(dir,alias);
  assert.throws(()=>privatePocketSocketPath(path.join(alias,"pocket.sock")),/private/);
  assert.throws(()=>new PocketBridge(null,null,8788),/Invalid/);
});
