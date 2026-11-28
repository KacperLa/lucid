import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { isPocketSocketName, makePocketSocketPath } from "../src/acp/pocket_socket.mjs";
import { PocketBridge, classifySocketProbe } from "../src/acp/pocket_bridge.mjs";

const host = { busy: false, scheduleIdleCheck() {} };

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-reclaim-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return makePocketSocketPath("w1:p2", "default", path.join(dir, ".lucid-pocket"));
}

const bindHelper = `
const net=require("node:net");
const server=net.createServer();
server.listen(process.argv[1],()=>{
  require("node:fs").chmodSync(process.argv[1],0o600);
  process.stdout.write("listening\\n");
});
setInterval(()=>{},1000);
`;

async function staleSocket(t, socketPath) {
  const child = spawn(process.execPath, ["-e", bindHelper, socketPath]);
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  child.stdout.setEncoding("utf8");
  let out = "";
  for await (const chunk of child.stdout) {
    out += chunk;
    if (out.includes("listening")) break;
  }
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.equal(lstatSync(socketPath).isSocket(), true);
}

test("probe classification is tri-state", () => {
  assert.equal(classifySocketProbe({ connected: true }), "live");
  assert.equal(classifySocketProbe({ code: "ECONNREFUSED" }), "dead");
  assert.equal(classifySocketProbe({ code: "ENOENT" }), "dead");
  assert.equal(classifySocketProbe({ code: "ETIMEDOUT" }), "uncertain");
  assert.equal(classifySocketProbe({ code: "EACCES" }), "uncertain");
  assert.equal(classifySocketProbe({ code: "EPROTO" }), "uncertain");
  assert.equal(classifySocketProbe({ isSocket: false }), "uncertain");
});

test("a live bridge is never unlinked and a rival fails clearly", { skip: process.platform === "win32" }, async (t) => {
  const socketPath = setup(t);
  const bridge = new PocketBridge(host, socketPath);
  t.after(() => bridge.close());
  await bridge.listen();
  const before = lstatSync(socketPath);

  const rival = new PocketBridge(host, socketPath);
  await assert.rejects(() => rival.listen(), /already running for this pane/);
  await rival.close();

  const after = lstatSync(socketPath);
  assert.equal(after.isSocket(), true);
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
  assert.deepEqual(readdirSync(path.dirname(socketPath)), [path.basename(socketPath)]);
});

test("a stale socket left by a SIGKILLed holder is taken over", { skip: process.platform === "win32" }, async (t) => {
  const socketPath = setup(t);
  await staleSocket(t, socketPath);
  const bridge = new PocketBridge(host, socketPath);
  t.after(() => bridge.close());
  assert.equal(await bridge.listen(), socketPath);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);
  await bridge.close();
  assert.equal(existsSync(socketPath), false);
});

test("an uncertain probe never unlinks the socket", { skip: process.platform === "win32" }, async (t) => {
  const socketPath = setup(t);
  await staleSocket(t, socketPath);
  const before = lstatSync(socketPath);

  // A probe that never connects or errors out leaves liveness unknown.
  t.mock.method(net, "createConnection", () => {
    const socket = new EventEmitter();
    socket.destroy = () => {};
    socket.setTimeout = (_ms, callback) => setTimeout(callback, 0);
    return socket;
  });

  const bridge = new PocketBridge(host, socketPath);
  await assert.rejects(() => bridge.listen(), /Could not verify the Pocket socket is stale/);
  await bridge.close();

  const after = lstatSync(socketPath);
  assert.equal(after.isSocket(), true);
  assert.equal(after.ino, before.ino);
  assert.deepEqual(readdirSync(path.dirname(socketPath)), [path.basename(socketPath)]);
});

test("a non-socket at the path is left untouched", { skip: process.platform === "win32" }, async (t) => {
  const socketPath = setup(t);
  writeFileSync(socketPath, "not a socket", { mode: 0o600 });
  const bridge = new PocketBridge(host, socketPath);
  await assert.rejects(() => bridge.listen(), /Unsafe Pocket socket/);
  await bridge.close();
  assert.equal(readFileSync(socketPath, "utf8"), "not a socket");
});

test("an inode change between probe and unlink leaves the new file alone", { skip: process.platform === "win32" }, async (t) => {
  const socketPath = setup(t);
  await staleSocket(t, socketPath);
  const before = lstatSync(socketPath);

  const realLstat = fs.lstatSync;
  let socketStats = 0;
  t.mock.method(fs, "lstatSync", (target, ...rest) => {
    const stat = realLstat(target, ...rest);
    // First two reads validate the probed inode; the third simulates a swap.
    if (target === socketPath && ++socketStats === 3) {
      return { ...stat, ino: stat.ino + 1, isSocket: () => true };
    }
    return stat;
  });

  const bridge = new PocketBridge(host, socketPath);
  await assert.rejects(() => bridge.listen(), /Pocket socket changed during reclamation/);
  await bridge.close();

  const after = lstatSync(socketPath);
  assert.equal(after.isSocket(), true);
  assert.equal(after.ino, before.ino);
});

test("concurrent listen calls on one path have exactly one winner", { skip: process.platform === "win32" }, async (t) => {
  const socketPath = setup(t);
  const a = new PocketBridge(host, socketPath);
  const b = new PocketBridge(host, socketPath);
  t.after(async () => { await a.close(); await b.close(); });

  const results = await Promise.allSettled([a.listen(), b.listen()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const failed = results.find((r) => r.status === "rejected");
  assert.match(String(failed.reason?.message), /already running for this pane|registration is busy for this pane/);

  assert.equal(lstatSync(socketPath).isSocket(), true);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.dirname(socketPath)), [path.basename(socketPath)]);
});

test("a stale lock left by a dead pid is recovered", { skip: process.platform === "win32" }, async (t) => {
  const socketPath = setup(t);
  const lockPath = `${socketPath}.lock`;
  assert.equal(isPocketSocketName(path.basename(lockPath)), false);
  writeFileSync(lockPath, "999999999", { mode: 0o600 });

  const bridge = new PocketBridge(host, socketPath);
  t.after(() => bridge.close());
  assert.equal(await bridge.listen(), socketPath);
  assert.equal(existsSync(lockPath), false);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);
});
