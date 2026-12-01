import readline from "node:readline";
const SID = "fixture";
// "", "throw" (JSON-RPC error on cancel), or "ignore" (never answers the prompt).
const cancelMode = process.argv[2] || "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc:"2.0", ...m })+"\n");
const update = (update) => send({method:"session/update",params:{sessionId:SID,update}});
const message = (text) => update({sessionUpdate:"agent_message_chunk",content:{type:"text",text}});
const lines = readline.createInterface({input:process.stdin});
let pending, waitingTurn, turn=0;
for await (const line of lines) {
  const m = JSON.parse(line);
  if(m.method==="initialize") {
    const result={protocolVersion:1,agentInfo:{name:"Mock ACP",version:"1"}};
    if(cancelMode==="ignore") result.agentCapabilities={sessionCapabilities:{resume:true}};
    send({id:m.id,result});
  }
  if(m.method==="session/new" || m.method==="session/resume") send({id:m.id,result:{sessionId:SID}});
  if(m.method==="session/prompt") {
    turn++;
    const text=m.params.prompt[0].text;
    update({sessionUpdate:"tool_call",toolCallId:"check",title:"Read a fixture",status:"pending"});
    if(text==="Wait for stop") {
      waitingTurn=m.id;
    } else if(text==="Fail this turn") {
      send({id:m.id,error:{code:-32000,message:"boom"}});
    } else if(turn===1 && cancelMode==="") {
      pending=m.id;
      send({id:"mock-permission",method:"session/request_permission",params:{sessionId:SID,
        toolCall:{toolCallId:"check",title:"Read a fixture",kind:"read",
          locations:[{path:"fixtures/sample.txt"}]},
        options:[{optionId:"yes",name:"Permit the sample read",kind:"allow_once"},
          {optionId:"always",name:"Always allow",kind:"allow_always"},{optionId:"no",name:"Decline",kind:"reject_once"}]}});
    } else {
      message(`Answer received in turn ${turn}: ${text}`);
      send({id:m.id,result:{stopReason:"end_turn"}});
    }
  }
  if(m.id==="mock-permission" && m.result && pending!==undefined) {
    const option=m.result.outcome.optionId;
    message(`Decision: ${option}. Which fixture should I use?`);
    update({sessionUpdate:"agent_message_chunk",content:{type:"image",mimeType:"image/png",
      data:"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNwmfkfCBiAGMgCAEJ2CbOC0JEYAAAAAElFTkSuQmCC"}});
    send({id:pending,result:{stopReason:"end_turn"}});
    pending=undefined;
  }
  if(m.method==="session/cancel" && m.params.sessionId===SID && waitingTurn!==undefined) {
    if(cancelMode==="throw") {
      send({id:waitingTurn,error:{code:-32000,message:"Agent interrupted"}});
      waitingTurn=undefined;
    } else if(cancelMode==="ignore") {
      // Answer too late to count. A correct host has already ended the turn
      // and must not emit a second done when this result shows up.
      const lateId=waitingTurn;
      setTimeout(()=>{
        if(waitingTurn!==lateId) return;
        send({id:lateId,result:{stopReason:"end_turn"}});
        waitingTurn=undefined;
      },8000);
    } else {
      send({id:waitingTurn,result:{stopReason:"cancelled"}});
      waitingTurn=undefined;
    }
  }
  if(m.method==="session/close") send({id:m.id,result:{}});
}
