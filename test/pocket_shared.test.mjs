import assert from "node:assert/strict";
import readline from "node:readline";
import { once, EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, existsSync, lstatSync, chmodSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { makePocketSocketPath, normalizePocketHerdrSession, pocketPaneIndex, pocketRegistryDir, privatePocketSocketPath, isPocketSocketName } from "../src/acp/pocket_socket.mjs";
import { PocketBridge } from "../src/acp/pocket_bridge.mjs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionHost } from "../src/acp/host.mjs";
import { parseCliArgs } from "../src/config.mjs";
const cli=fileURLToPath(new URL("../bin/lucid.mjs",import.meta.url));
const fixture=fileURLToPath(new URL("./fixtures/pocket_agent.mjs",import.meta.url));

test("a plain launch in Herdr registers, without opt-in flags",()=>{
  const env={HERDR_PANE_ID:"w1:p2",HERDR_SESSION:"work"};
  assert.deepEqual(parseCliArgs([],env).pocket,{paneId:"w1:p2",herdrSession:"work"});
  assert.deepEqual(parseCliArgs([],{HERDR_PANE_ID:"w1:p2"}).pocket,{paneId:"w1:p2",herdrSession:undefined});
  assert.equal(parseCliArgs([],{}).pocket,undefined);
  for (const args of [["--direct"],["--bypass"],["--resume"],["bg"]]) {
    assert.equal(parseCliArgs(args,env).pocket,undefined);
  }
  for (const flag of ["--pocket-port","--pocket-token-file","--pocket-socket"]) {
    assert.throws(()=>parseCliArgs([flag,"old"],env),/Unknown argument/);
  }
});

test("the registry lives in the passwd home, not $HOME",()=>{
  const oldHome=process.env.HOME;
  const passwdHome=os.userInfo().homedir;
  try {
    process.env.HOME=path.join(tmpdir(),"lucid-fake-home");
    assert.equal(pocketRegistryDir(),path.join(passwdHome,".lucid-pocket"));
    assert.equal(pocketRegistryDir().startsWith(passwdHome),true);
  } finally {
    if (oldHome===undefined) delete process.env.HOME; else process.env.HOME=oldHome;
  }
});

function pocketHost(dir,pocket) {
  const launchSpec={name:"Mock ACP",command:process.execPath,args:[fixture]};
  const host=new SessionHost({hostId:"pocket-spec",socketPath:path.join(dir,"h.sock"),bgDir:dir,cwd:dir,launchSpec,pocket});
  host.initResult={protocolVersion:1};
  return host;
}

test("the host binds the spec's Herdr session and root, not the live environment",{skip:process.platform==="win32"},(t)=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lucid-spec-"));
  const registry=path.join(dir,".lucid-pocket");
  const oldSession=process.env.HERDR_SESSION;
  t.after(()=>{
    if (oldSession===undefined) delete process.env.HERDR_SESSION; else process.env.HERDR_SESSION=oldSession;
    rmSync(dir,{recursive:true,force:true});
  });
  const host=pocketHost(dir,{paneId:"w1:p2",herdrSession:"work",root:registry});
  process.env.HERDR_SESSION="changed";
  host.preparePocket();
  assert.equal(host.pocketError,"");
  assert.equal(host.pocketHerdrSession,"work");
  assert.equal(host.pocket.socketPath,makePocketSocketPath("w1:p2","work",registry));
});

test("a failed Pocket setup records pocketError instead of throwing",{skip:process.platform==="win32"},(t)=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lucid-fail-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));

  const invalid=pocketHost(dir,{paneId:"w1:p2",herdrSession:"bad/name",root:path.join(dir,".lucid-pocket")});
  invalid.preparePocket();
  assert.equal(invalid.pocket,null);
  assert.match(invalid.pocketError,/Invalid Herdr session/);

  // A registry directory readable by others must fail rather than bind there.
  const unsafeRoot=path.join(dir,"unsafe-home",".lucid-pocket");
  mkdirSync(unsafeRoot,{recursive:true,mode:0o700});
  chmodSync(unsafeRoot,0o755);
  const unsafe=pocketHost(dir,{paneId:"w1:p2",herdrSession:"default",root:unsafeRoot});
  unsafe.preparePocket();
  assert.equal(unsafe.pocket,null);
  assert.match(unsafe.pocketError,/private, owned directory/);
});

test("Pocket discovers multiple sockets and shares prompts and permissions",{
  timeout:20000, skip:process.platform==="win32"
},async (t)=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lucid-shared-"));
  const hostId="shared-smoke";
  const socketPath=path.join(dir,"h.sock");
  const oldPane=process.env.HERDR_PANE_ID, oldSession=process.env.HERDR_SESSION;
  delete process.env.HERDR_SESSION;
  process.env.HERDR_PANE_ID="w1:p2";
  const registry=path.join(dir,".lucid-pocket");
  const pocketSocket=makePocketSocketPath("w1:p2","default",registry);
  const launchSpec={name:"Mock ACP",command:process.execPath,args:[fixture]};
  // Exercise the real SessionHost dispatcher with an in-process imitation of
  // the TUI's Unix socket. The private bridge and ACP stdio are real.
  const host=new SessionHost({hostId,socketPath,bgDir:dir,cwd:dir,launchSpec,
    pocket:{...parseCliArgs([]).pocket,root:registry}});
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
    if (oldPane===undefined) delete process.env.HERDR_PANE_ID; else process.env.HERDR_PANE_ID=oldPane;
    if (oldSession===undefined) delete process.env.HERDR_SESSION; else process.env.HERDR_SESSION=oldSession;
    rmSync(dir,{recursive:true,force:true});
  });
  process.env.HERDR_PANE_ID="w1:p2";
  host.initResult=await host.acp.start();
  host.preparePocket();
  assert.equal(existsSync(pocketSocket),false);
  assert.deepEqual(readdirSync(registry),[]);
  const session=(await tui.createSession(dir)).sessionId;
  assert.equal(existsSync(pocketSocket),true);
  assert.equal(lstatSync(pocketSocket).mode & 0o777,0o600);
  async function list() {
    const child=spawn(process.execPath,[cli,"pocket","list","--root",registry]);
    let stdout="";
    child.stdout.on("data",chunk=>{stdout+=chunk});
    assert.equal((await once(child,"close"))[0],0);
    return JSON.parse(stdout);
  }
  assert.equal(lstatSync(pocketSocket).mode & 0o777,0o600);
  assert.equal(lstatSync(registry).mode & 0o777,0o700);
  assert.deepEqual(readdirSync(registry),[path.basename(pocketSocket)]);
  assert.deepEqual((await list()).sessions,[{paneId:"w1:p2",label:"Mock ACP"}]);
  const secondBridge=new PocketBridge(host,makePocketSocketPath("w1:p3","default",registry));
  t.after(()=>secondBridge.close());
  await secondBridge.listen();
  secondBridge.sessionMetadata={version:1,paneId:"w1:p3",label:"Other ACP"};
  assert.deepEqual((await list()).sessions.map(x=>x.paneId).sort(),["w1:p2","w1:p3"]);
  secondBridge.sessionMetadata={version:1,paneId:"w1:p2",label:"Other ACP"};
  assert.deepEqual((await list()).sessions,[]);
  await secondBridge.close();
  async function phone(after,instance) {
    const socket=net.createConnection({path:pocketSocket});
    await once(socket,"connect");
    const lines=readline.createInterface({input:socket})[Symbol.asyncIterator]();
    const send=msg=>socket.write(JSON.stringify(msg)+"\n");
    send({op:"hello",version:3,paneId:"w1:p2",herdrSession:"default",instance,after});
    const take=async pred=>{
      for(let i=0;i<1000;i++){
        const line=await lines.next();
        assert.equal(line.done,false,"Pocket socket closed before the expected event arrived");
        const v=JSON.parse(line.value);
        if(pred(v))return v;
      }
      assert.fail("Pocket event was not observed within 1000 lines");
    };
    const hello=await take(x=>x.type==="hello");
    const pending=[];
    await take(x=>{
      if(x.type==="pendingPermission") pending.push(x);
      return x.type==="synced";
    });
    return {close:()=>socket.end(),send,take,hello,pending};
  }
  const first=await phone();
  t.after(()=>first.close());
  assert.deepEqual((await list()).sessions,[{paneId:"w1:p2",label:"Mock ACP"}]);
  const removed=spawn(process.execPath,[cli,"pocket","connect","w1:p3"]);
  let removedError="";
  removed.stderr.on("data",chunk=>{removedError+=chunk});
  assert.notEqual((await once(removed,"close"))[0],0);
  assert.match(removedError,/Unknown argument: pocket connect w1:p3/);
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
  assert.equal(second.pending[0].permissionId,approval.permissionId);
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
  await second.take(x=>x.type==="done");

  // A turn started from either surface uses the same ACP session and can
  // be stopped from Pocket, including after reconnecting to an active turn.
  const cancelled=once(tui,"promptDone");
  await tui.sendPrompt(session,[{type:"text",text:"Wait for stop"}],{text:"Wait for stop"});
  const running=await second.take(x=>x.type==="user");
  second.close();
  const third=await phone(running.seq,instance);
  t.after(()=>third.close());
  assert.equal(third.hello.canCancelTurn,true);
  assert.equal(third.hello.activeTurnSeq,running.seq);

  third.send({op:"cancelTurn",id:"stale-stop",instance,turnSeq:running.seq-1});
  assert.equal((await third.take(x=>x.type==="ack")).error,"turn_not_active");
  third.send({op:"cancelTurn",id:"stop",instance,turnSeq:running.seq});
  assert.equal((await third.take(x=>x.type==="ack")).ok,true);
  assert.equal((await third.take(x=>x.type==="done")).reason,"cancelled");
  assert.equal((await cancelled)[0].stopReason,"cancelled");

  third.send({op:"cancelTurn",id:"idle-stop",instance,turnSeq:running.seq});
  assert.equal((await third.take(x=>x.type==="ack")).error,"turn_not_active");
  third.send({op:"prompt",id:"after-stop",instance,text:"Still here"});
  assert.equal((await third.take(x=>x.type==="ack")).ok,true);
  assert.match((await third.take(x=>x.type==="text")).text,/Still here/);
  assert.equal((await third.take(x=>x.type==="done")).reason,"end_turn");
  await host.closePocket();
  assert.equal(existsSync(pocketSocket),false);
  assert.deepEqual((await list()).sessions,[]);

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

});

test("pane index is stable across launches and separated by pane and Herdr session",()=>{
  const a=pocketPaneIndex("default","w1:p2");
  assert.equal(a,pocketPaneIndex(undefined,"w1:p2"));
  assert.equal(a,pocketPaneIndex(null,"w1:p2"));
  assert.equal(normalizePocketHerdrSession(null),"default");
  assert.notEqual(a,pocketPaneIndex("work","w1:p2"));
  assert.notEqual(a,pocketPaneIndex("default","w1:p3"));
  assert.throws(()=>pocketPaneIndex("bad/name","w1:p2"));
  assert.throws(()=>pocketPaneIndex("default","not-a-pane"));
});

test("an indexed bridge refuses the same pane ID under a different Herdr session",t=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lucid-scope-"));
  const filename=makePocketSocketPath("w1:p2","work",path.join(dir,".lucid-pocket"));
  assert.equal(path.basename(filename),`p2-${pocketPaneIndex("work","w1:p2")}.sock`);
  assert.equal(isPocketSocketName(path.basename(filename)),true);
  assert.equal(isPocketSocketName("pocket-0314dd5f3ea6f171e257.sock"),false);
  const host={busy:false,scheduleIdleCheck(){}};
  const bridge=new PocketBridge(host,filename);
  t.after(async()=>{await bridge.close();rmSync(dir,{recursive:true,force:true});});
  bridge.sessionMetadata={version:1,paneId:"w1:p2",herdrSession:"work",label:"Mock ACP"};
  function firstReply(payload) {
    const socket=new EventEmitter();
    const replies=[];
    socket.writableLength=0;
    socket.write=socket.end=msg=>replies.push(JSON.parse(msg));
    socket.destroy=()=>{socket.destroyed=true;socket.emit("close");};
    bridge.accept(socket);
    try {
      socket.emit("data",Buffer.from(JSON.stringify(payload)+"\n"));
      return replies[0];
    } finally {socket.destroy();}
  }
  assert.equal(firstReply({op:"describe",version:1}).herdrSession,"work");
  assert.equal(firstReply({op:"hello",version:3,paneId:"w1:p2",herdrSession:"default"}).error,"authentication_failed");
  const hello=firstReply({op:"hello",version:3,paneId:"w1:p2",herdrSession:"work"});
  assert.equal(hello.type,"hello");
  assert.equal(hello.paneId,"w1:p2");
  assert.equal(hello.herdrSession,"work");
});

const bindHelper=`
const net=require("node:net");
const server=net.createServer();
server.listen(process.argv[1],()=>{
  require("node:fs").chmodSync(process.argv[1],0o600);
  process.stdout.write("listening\\n");
});
setInterval(()=>{},1000);
`;

async function waitForOutput(child,needle) {
  child.stdout.setEncoding("utf8");
  let out="";
  for await (const chunk of child.stdout) {
    out+=chunk;
    if (out.includes(needle)) return;
  }
  throw new Error("helper exited before it was listening");
}

test("a stale Pocket socket is taken over, a live one is never unlinked",{skip:process.platform==="win32"},async(t)=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lucid-stale-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const socketPath=makePocketSocketPath("w1:p2","default",path.join(dir,".lucid-pocket"));
  const child=spawn(process.execPath,["-e",bindHelper,socketPath]);
  t.after(()=>child.kill("SIGKILL"));
  await waitForOutput(child,"listening");
  child.kill("SIGKILL");
  await once(child,"exit");
  assert.equal(lstatSync(socketPath).isSocket(),true);

  const host={busy:false,scheduleIdleCheck(){}};
  const bridge=new PocketBridge(host,socketPath);
  t.after(()=>bridge.close());
  assert.equal(await bridge.listen(),socketPath);
  assert.equal(lstatSync(socketPath).mode & 0o777,0o600);

  const rival=new PocketBridge(host,socketPath);
  await assert.rejects(()=>rival.listen(),/already running for this pane/);
  assert.equal(lstatSync(socketPath).isSocket(),true);

  await bridge.close();
  assert.equal(existsSync(socketPath),false);
});
