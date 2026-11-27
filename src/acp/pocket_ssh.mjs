import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { parseArgs } from "node:util";

export async function pocketSsh(argv, input=process.stdin, output=process.stdout) {
  const { values } = parseArgs({ args: argv, options: {
    port: { type:"string" }, "token-file": { type:"string" }, check: { type:"boolean" },
  }});
  const port = Number(values.port);
  if (!/^[0-9]{1,5}$/.test(values.port || "") || port < 1 || port > 65535 || !values["token-file"]) {
    throw new Error("Missing local bridge settings");
  }
  const file = path.resolve(values["token-file"]);
  const dir = fs.lstatSync(path.dirname(file));
  const uid = process.getuid?.();
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || (uid !== undefined && dir.uid !== uid)) throw new Error("Unsafe bridge directory");
  const fd=fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let token;
  try {
    const info=fs.fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid) || info.size !== 65) throw new Error("Unsafe bridge credential");
    token=fs.readFileSync(fd,"utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("Invalid local bridge credential");
  } finally { fs.closeSync(fd); }

  const socket=net.createConnection({host:"127.0.0.1",port});
  const dial=setTimeout(()=>socket.destroy(new Error("Bridge unavailable")),3000);
  try { await once(socket,"connect"); } finally {clearTimeout(dial);}
  if (values.check) {
    socket.on("error",()=>{});
    socket.destroy();
    output.write("lucid-pocket-ssh-v1\n");
    return;
  }
  const done=once(socket,"close");
  socket.on("error",()=>{});
  const deadline=setTimeout(()=>socket.destroy(),4500);
  let prefix=Buffer.alloc(0);
  const cleanup=()=>{clearTimeout(deadline);input.unpipe(socket);input.pause();};
  const handle=(chunk)=>{
    const newline=chunk.indexOf(10);
    const before=newline<0?chunk:chunk.subarray(0,newline);
    if (prefix.length+before.length>4096) {socket.destroy();return;}
    prefix=Buffer.concat([prefix,before]);
    if (newline<0) return;
    clearTimeout(deadline);
    input.off("data",handle);
    let hello;
    try {hello=JSON.parse(prefix.toString("utf8"));} catch {socket.destroy();return;}
    if (hello?.op!=="hello" || hello?.version!==1) {socket.destroy();return;}
    socket.write(JSON.stringify({op:"hello",version:1,token,instance:typeof hello.instance==="string"?hello.instance:undefined,
      after:Number.isSafeInteger(hello.after)?hello.after:undefined})+"\n");
    token="";
    if (newline+1<chunk.length) socket.write(chunk.subarray(newline+1));
    input.pipe(socket);
  };
  socket.pipe(output,{end:false});
  input.on("data",handle);
  input.once("end",()=>socket.end());
  input.once("error",()=>socket.destroy());
  output.once("error",()=>socket.destroy());
  try {await done;} finally {input.off("data",handle);cleanup();}
}
