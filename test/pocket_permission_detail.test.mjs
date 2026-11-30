import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PocketBridge } from "../src/acp/pocket_bridge.mjs";
import { permissionView } from "../src/acp/permissions.mjs";

function harness(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-pocket-permission-"));
  const bridge = new PocketBridge({ busy: true, sessionId: "s", scheduleIdleCheck(){} }, path.join(dir, "pocket.sock"));
  bridge.sessionMetadata={version:1,paneId:"w1:p2",label:"Lucid"};
  function connect() {
    const records=[];
    const socket=new EventEmitter();
    Object.assign(socket,{destroyed:false,writableLength:0,write:line=>records.push(JSON.parse(line)),
      destroy(){this.destroyed=true;this.emit("close");}});
    bridge.accept(socket);
    socket.emit("data",Buffer.from('{"op":"hello","version":2,"paneId":"w1:p2"}\n'));
    return records;
  }
  t.after(async()=>{await bridge.close();rmSync(dir,{recursive:true,force:true});});
  return { bridge, connect };
}

test("any pending prompt is the same shared display model on the wire", (t) => {
  const {bridge,connect}=harness(t);
  const live=connect();
  const kinds=["execute","edit","delete","move","fetch","switch_mode","other"];
  for (const [index,kind] of kinds.entries()) {
    const params={sessionId:"s",title:`Review ${kind}`,description:"Details from Lucid",
      toolCall:{kind,title:"Tool label",rawInput:{path:"/fixture",description:"private live detail"}},
      options:[{optionId:"always",name:"Always allow",kind:"allow_always"},
        {optionId:"custom",name:"Custom option",kind:"future_kind"}]};
    const id=`p${index}`;
    bridge.permission({params},id);
    const card=bridge.pending.get(id).view;
    assert.deepEqual(card,{type:"permission",permissionId:id,...permissionView(params)});
    assert.deepEqual(live.at(-1),{...card,seq:bridge.sequence});
  }
  assert.equal(bridge.pending.size,kinds.length);
  assert.doesNotMatch(JSON.stringify(bridge.log),/private live detail|Details from Lucid/);
});

test("late inputs match the same tool and pending cards reconnect independently of replay", (t) => {
  const {bridge,connect}=harness(t);
  bridge.mirrorPrompt("test","p");
  bridge.mirrorUpdate({sessionId:"s",update:{sessionUpdate:"tool_call",toolCallId:"t",kind:"execute",title:"bash"}});
  bridge.mirrorUpdate({sessionId:"s",update:{sessionUpdate:"tool_call_update",toolCallId:"t",rawInput:{command:"pwd"}}});
  for(let i=0;i<40;i++) bridge.permission({params:{toolCall:{toolCallId:"t"}}},`p${i}`);
  const pending=connect().filter(x=>x.type==="pendingPermission");
  assert.equal(pending.length,40);
  assert.equal(pending[0].detail,"$ pwd");
  bridge.mirrorPermissionResolved("p0","option",false);
  const after=connect();
  assert.equal(after.filter(x=>x.type==="pendingPermission").length,39);
  assert.equal(after.some(x=>x.type==="pendingPermission" && x.permissionId==="p0"),false);
  assert.deepEqual(after.find(x=>x.type==="permission" && x.permissionId==="p0"),
    {type:"permission",permissionId:"p0",seq:4});
});
