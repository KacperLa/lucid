import assert from "node:assert/strict";
import net from "node:net";
import readline from "node:readline";
import { once, EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionHost } from "../src/acp/host.mjs";
import { parseCliArgs } from "../src/config.mjs";
const fixture=fileURLToPath(new URL("./fixtures/pocket_agent.mjs",import.meta.url));

test("normal Lucid launch flags opt in to a new hosted session without bypass",()=>{
  assert.equal(parseCliArgs(["--pocket-port","8788","--pocket-token-file","token"]).pocket.port,8788);
  assert.throws(()=>parseCliArgs(["--direct","--pocket-port","8788","--pocket-token-file","token"]));
  assert.throws(()=>parseCliArgs(["--bypass","--pocket-port","8788","--pocket-token-file","token"]));
});

test("one SessionHost serves TUI and Pocket in both directions with shared permissions",{
  timeout:20000
},async (t)=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lucid-shared-"));
  const tokenFile=path.join(dir,"token");
  const hostId="shared-smoke";
  const socketPath=path.join(dir,"h.sock");
  const portServer=net.createServer().listen(0,"127.0.0.1");
  await once(portServer,"listening");
  const port=portServer.address().port;
  await new Promise(resolve=>portServer.close(resolve));
  const launchSpec={name:"Mock ACP",command:process.execPath,args:[fixture]};
  // Exercise the real SessionHost dispatcher with an in-process imitation of
  // the TUI's Unix socket. TCP, ACP stdio and the Android connector are separate.
  const host=new SessionHost({hostId,socketPath,bgDir:dir,cwd:dir,launchSpec,pocket:{port,tokenFile}});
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
  const token=readFileSync(tokenFile,"utf8").trim();
  assert.deepEqual(JSON.parse(readFileSync(tokenFile+".session","utf8")),{paneId:"w1:p2",label:"Mock ACP"});
  async function phone(after,instance) {
    const socket=net.createConnection({host:"127.0.0.1",port});
    const lines=readline.createInterface({input:socket})[Symbol.asyncIterator]();
    await once(socket,"connect");
    const send=msg=>socket.write(JSON.stringify(msg)+"\n");
    send({op:"hello",version:1,token,instance,after});
    const take=async pred=>{
      for(;;){const line=await lines.next();assert.equal(line.done,false);const v=JSON.parse(line.value);if(pred(v))return v;}
    };
    const hello=await take(x=>x.type==="hello");
    await take(x=>x.type==="synced");
    return {socket,send,take,hello};
  }
  const first=await phone();
  t.after(()=>first.socket.destroy());
  const p1=once(tui,"permissionRequest");
  await tui.sendPrompt(session,[{type:"text",text:"TUI prompt"}],{text:"TUI prompt"});
  assert.equal((await first.take(x=>x.type==="user")).text,"TUI prompt");
  const approval=await first.take(x=>x.type==="permission");
  const [handle]=await p1;
  assert.equal(handle.permId,approval.permissionId);
  const instance=first.hello.instance;
  first.send({op:"prompt",id:"busy",instance,text:"must not run"});
  assert.equal((await first.take(x=>x.type==="ack")).error,"turn_running");
  first.socket.destroy();
  const second=await phone(approval.seq,instance);
  t.after(()=>second.socket.destroy());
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
  const unplugged=net.createConnection({host:"127.0.0.1",port});
  const [err]=await once(unplugged,"error");
  assert.equal(err.code,"ECONNREFUSED");
});
