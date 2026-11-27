import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadUserConfig, resolveAgentLaunch } from "../config.mjs";
import { AcpClient } from "./client.mjs";
import { PocketBridge } from "./pocket_bridge.mjs";

export async function runPocketBridge(argv) {
  const { values } = parseArgs({ args: argv, options: {
    port: { type: "string", default: "8788" }, agent: { type: "string" }, cmd: { type: "string" }, cwd: { type: "string" },
    "token-file": { type: "string" }, help: { type: "boolean" },
  }});
  if (values.help) {
    process.stdout.write("Usage: lucid pocket --token-file <new private file> [--port 8788] [--agent <preset> | --cmd <command>] [--cwd <directory>]\n");
    return;
  }
  const port = Number(values.port);
  if (!values["token-file"] || !/^\d{1,5}$/.test(values.port) || port > 65535) throw new Error("Set --token-file and a valid port (0–65535)");
  const cwd = fs.realpathSync(values.cwd || process.cwd());
  if (!fs.statSync(cwd).isDirectory()) throw new Error("--cwd must be a directory");
  const launch = resolveAgentLaunch({ agent: values.agent, cmd: values.cmd }, loadUserConfig());
  if ((launch.args || []).some((a) => /(?:skip-permissions|full-access|auto-approve|no-sandbox|yolo)/i.test(a))) {
    throw new Error("Refusing to launch the Pocket bridge with a permission bypass");
  }
  const {token,file}=createPocketCredential(values["token-file"]);
  const bridge = new PocketBridge(new AcpClient(launch), token, port);
  try {
    const bound = await bridge.start(cwd);
    const stop = () => bridge.close().finally(() => { try { fs.unlinkSync(file); } catch {} });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    bridge.acp.once("disconnect", stop);
    process.stdout.write(`Pocket bridge ready on 127.0.0.1:${bound}. Pair through SSH.\n`);
  } catch (e) {
    try { fs.unlinkSync(file); } catch {}
    throw e;
  }
}

export function createPocketCredential(tokenFile) {
  const token = crypto.randomBytes(32).toString("hex");
  const file = path.resolve(tokenFile);
  const root = fs.lstatSync(path.dirname(file));
  if (!root.isDirectory() || root.isSymbolicLink() ||
      (typeof process.getuid === "function" && root.uid !== process.getuid()) || (root.mode & 0o077) !== 0) {
    throw new Error("Token file requires a private, owned directory (chmod 700)");
  }
  fs.writeFileSync(file, token + "\n", { mode: 0o600, flag: "wx" });
  return {token,file};
}
