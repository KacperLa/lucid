import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { isPocketSocketName, normalizePocketHerdrSession, pocketRegistryDir, privatePocketSocketPath, validPocketPane } from "./pocket_socket.mjs";

async function describe(file) {
  const socket = net.createConnection({path:privatePocketSocketPath(file,{existing:true})});
  const deadline = setTimeout(() => socket.destroy(new Error("No discovery reply")),800);
  let reply = Buffer.alloc(0);
  try {
    await once(socket,"connect");
    socket.write('{"op":"describe","version":1}\n');
    for await (const chunk of socket) {
      if (reply.length + chunk.length > 1000) break;
      reply = Buffer.concat([reply,chunk]);
      if (!reply.includes(10)) continue;
      const {version,paneId,label,herdrSession} = JSON.parse(reply.toString("utf8"));
      if (version === 1 && validPocketPane(paneId) && typeof label === "string" && label.length <= 100) {
        return {paneId,label,file,herdrSession:normalizePocketHerdrSession(herdrSession)};
      }
      break;
    }
  } finally { clearTimeout(deadline);socket.destroy(); }
  return null;
}

export async function discoverPocket(root=pocketRegistryDir(), probe=describe) {
  let names;
  try {
    privatePocketSocketPath(path.join(root,"probe.sock"));
    names=fs.readdirSync(root,{withFileTypes:true}).filter(d=>d.isSocket() && isPocketSocketName(d.name))
      .sort((a,b)=>a.name.localeCompare(b.name));
  } catch { return []; }
  // Probe only our private registry; stale files do not count as active sessions.
  const matches = new Map();
  for (let offset=0;offset<Math.min(names.length,128);offset+=32) {
    const group=await Promise.all(names.slice(offset,offset+32).map(async d=>{
      try { return await probe(path.join(root,d.name)); } catch { return null; }
    }));
    for (const entry of group) if (entry) {
      const index=JSON.stringify([entry.herdrSession,entry.paneId]);
      matches.set(index,matches.has(index)?null:entry);
    }
  }
  return [...matches.values()].filter(Boolean);
}

export async function pocketConnect(args,input=process.stdin,output=process.stdout) {
  const [action,paneId]=args;
  if (!(action==="list" && args.length===1) && !(action==="connect" && args.length===2 && validPocketPane(paneId))) {
    throw new Error("Usage: lucid pocket list | lucid pocket connect <pane>");
  }
  const herdrSession=normalizePocketHerdrSession(process.env.HERDR_SESSION);
  const sessions=(await discoverPocket()).filter(entry=>entry.herdrSession===herdrSession);
  if (action==="list") {
    output.write(JSON.stringify({version:1,sessions:sessions.map(({paneId,label})=>({paneId,label}))})+"\n");
    return;
  }
  const match=sessions.find(session=>session.paneId===paneId);
  if (!match) throw new Error("No verified Lucid session in that Herdr pane");
  const socket=net.createConnection({path:privatePocketSocketPath(match.file,{existing:true})});
  const dial=setTimeout(()=>socket.destroy(new Error("Bridge unavailable")),3000);
  try {await once(socket,"connect");} finally {clearTimeout(dial);}
  const done=once(socket,"close");
  const deadline=setTimeout(()=>socket.destroy(),4500);
  let prefix=Buffer.alloc(0);
  const handle=chunk=>{
    const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    const newline=bytes.indexOf(10);
    const before=newline<0?bytes:bytes.subarray(0,newline);
    if(prefix.length+before.length>4096) {socket.destroy();return;}
    prefix=Buffer.concat([prefix,before]);
    if(newline<0) return;
    clearTimeout(deadline);
    input.off("data",handle);
    let hello;
    try {hello=JSON.parse(prefix.toString("utf8"));} catch {socket.destroy();return;}
    if(hello?.op!=="hello" || hello?.version!==1) {socket.destroy();return;}
    socket.write(JSON.stringify({op:"hello",version:1,paneId,herdrSession,
      instance:typeof hello.instance==="string"?hello.instance:undefined,
      after:Number.isSafeInteger(hello.after)?hello.after:undefined})+"\n");
    if(newline+1<bytes.length) socket.write(bytes.subarray(newline+1));
    input.pipe(socket);
  };
  const onEnd=()=>socket.end();
  const onError=()=>socket.destroy();
  socket.pipe(output,{end:false});
  input.on("data",handle);
  input.once("end",onEnd);
  input.once("error",onError);
  output.once("error",onError);
  try {await done;} finally {
    clearTimeout(deadline);
    input.off("data",handle).off("end",onEnd).off("error",onError);
    output.off("error",onError);
    input.unpipe(socket).pause();
  }
}
