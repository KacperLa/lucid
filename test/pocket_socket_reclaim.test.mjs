import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { makePocketSocketPath } from "../src/acp/pocket_socket.mjs";
import { PocketBridge, classifySocketProbe } from "../src/acp/pocket_bridge.mjs";
import { abstractLockAddress, acquireFileLock, acquirePocketLock, releaseFileLock, releasePocketLock } from "../src/acp/pocket_lock.mjs";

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

// Binds under a restrictive umask and never chmods, reproducing a crash
// between bind and chmod that leaves an owned 0700 socket behind.
const umaskBindHelper = `
process.umask(0o077);
const net=require("node:net");
const server=net.createServer();
server.listen(process.argv[1],()=>{
  process.stdout.write("listening\\n");
});
setInterval(()=>{},1000);
`;

async function spawnUmaskSocket(t, socketPath) {
  const child = spawn(process.execPath, ["-e", umaskBindHelper, socketPath]);
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  child.stdout.setEncoding("utf8");
  let out = "";
  for await (const chunk of child.stdout) {
    out += chunk;
    if (out.includes("listening")) break;
  }
  assert.equal(lstatSync(socketPath).isSocket(), true);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o700);
  return child;
}

test("a stale pre-chmod socket is reclaimed and becomes 0600", { skip: process.platform === "win32" }, async (t) => {
  const socketPath = setup(t);
  const child = await spawnUmaskSocket(t, socketPath);
  child.kill("SIGKILL");
  await once(child, "exit");

  const bridge = new PocketBridge(host, socketPath);
  t.after(() => bridge.close());
  assert.equal(await bridge.listen(), socketPath);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);
  await bridge.close();
  assert.equal(existsSync(socketPath), false);
});

test("a live pre-chmod socket is refused and left untouched", { skip: process.platform === "win32" }, async (t) => {
  const socketPath = setup(t);
  await spawnUmaskSocket(t, socketPath);
  const before = lstatSync(socketPath);

  const rival = new PocketBridge(host, socketPath);
  await assert.rejects(() => rival.listen(), /already running for this pane/);
  await rival.close();

  const after = lstatSync(socketPath);
  assert.equal(after.isSocket(), true);
  assert.equal(after.mode & 0o777, 0o700);
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
  assert.deepEqual(readdirSync(path.dirname(socketPath)), [path.basename(socketPath)]);
});

const bridgeFixture = new URL("../src/acp/pocket_bridge.mjs", import.meta.url).href;

// A second Lucid process contends for the same stale socket. Both print their
// listen outcome and stay alive so the loser cannot take over a released socket.
const contender = `
(async () => {
  const { PocketBridge } = await import(process.argv[2]);
  const bridge = new PocketBridge({ busy: false, scheduleIdleCheck() {} }, process.argv[1]);
  try {
    await bridge.listen();
    process.stdout.write("BOUND\\n");
    await new Promise((resolve) => process.stdin.once("data", resolve));
    await bridge.close();
    process.exit(0);
  } catch (error) {
    process.stdout.write("FAILED " + error.message + "\\n");
    await bridge.close();
    process.exit(1);
  }
})();
`;

function spawnContender(socketPath) {
  const child = spawn(process.execPath, ["-e", contender, socketPath, bridgeFixture],
    { stdio: ["pipe", "pipe", "inherit"] });
  child.stdout.setEncoding("utf8");
  return child;
}

function awaitOutcome(child) {
  return new Promise((resolve) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (/^(BOUND|FAILED)\b/m.test(out) && out.includes("\n")) resolve(out);
    });
    child.once("exit", () => resolve(out));
  });
}

test("separate processes contending for one stale socket have exactly one winner",
  { skip: process.platform === "win32" }, async (t) => {
    const socketPath = setup(t);
    await staleSocket(t, socketPath);
    const first = spawnContender(socketPath);
    const second = spawnContender(socketPath);
    t.after(() => { for (const child of [first, second]) { try { child.kill("SIGKILL"); } catch {} } });

    const [a, b] = await Promise.all([awaitOutcome(first), awaitOutcome(second)]);
    const results = [a, b];
    assert.equal(results.filter((out) => /^BOUND/m.test(out)).length, 1);
    const failed = results.find((out) => /^FAILED/m.test(out));
    assert.match(failed, /already running for this pane|registration is busy for this pane/);

    assert.equal(lstatSync(socketPath).isSocket(), true);
    assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(path.dirname(socketPath)), [path.basename(socketPath)]);

    const winner = /^BOUND/m.test(a) ? first : second;
    winner.stdin.write("release\n");
    await once(winner, "exit");
  });

test("the kernel releases an abstract lock when its holder is killed", { skip: process.platform !== "linux" }, async (t) => {
  const socketPath = setup(t);
  const lockModule = new URL("../src/acp/pocket_lock.mjs", import.meta.url).href;
  const holder = spawn(process.execPath, ["-e", `
(async () => {
  const { acquirePocketLock } = await import(process.argv[2]);
  await acquirePocketLock(process.argv[1]);
  process.stdout.write("LOCKED\\n");
  setInterval(() => {}, 1000);
})();
`, socketPath, lockModule], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { try { holder.kill("SIGKILL"); } catch {} });
  holder.stdout.setEncoding("utf8");
  let out = "";
  for await (const chunk of holder.stdout) {
    out += chunk;
    if (out.includes("LOCKED")) break;
  }
  holder.kill("SIGKILL");
  await once(holder, "exit");

  const lock = await acquirePocketLock(socketPath, { waitMs: 1000 });
  await releasePocketLock(lock);
});

test("different pane sockets hold abstract locks concurrently", { skip: process.platform !== "linux" }, async (t) => {
  const firstPath = setup(t);
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-lock-other-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secondPath = makePocketSocketPath("w1:p3", "default", path.join(dir, ".lucid-pocket"));
  assert.notEqual(abstractLockAddress(firstPath), abstractLockAddress(secondPath));

  const first = await acquirePocketLock(firstPath);
  const second = await acquirePocketLock(secondPath);
  await releasePocketLock(first);
  await releasePocketLock(second);
});

test("file lock fallback never removes a lock with another token", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-file-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "pane.lock");
  const lock = await acquireFileLock(lockPath, { waitMs: 100 });
  assert.equal(lstatSync(lockPath).mode & 0o777, 0o600);

  // Simulate another owner replacing the lock while the old inode is reused.
  const replacement = `${"b".repeat(32)} ${process.pid}\n`;
  const original = lstatSync(lockPath);
  writeFileSync(lockPath, replacement, { mode: 0o600 });
  const realLstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target, ...rest) =>
    target === lockPath ? original : realLstat(target, ...rest));

  await releaseFileLock(lock);
  assert.equal(readFileSync(lockPath, "utf8"), replacement);
});

test("file lock fallback fails closed on a dead holder without deleting its lock", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-file-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "pane.lock");
  const stale = `${"a".repeat(32)} 999999999\n`;
  writeFileSync(lockPath, stale, { mode: 0o600 });

  await assert.rejects(() => acquireFileLock(lockPath, { waitMs: 80 }),
    /registration is busy for this pane: stale lock .*remove that file/);
  assert.equal(readFileSync(lockPath, "utf8"), stale);
});

test("file lock fallback waits for a live holder and releases its own lock", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-file-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "pane.lock");
  const lock = await acquireFileLock(lockPath, { waitMs: 100 });
  await assert.rejects(() => acquireFileLock(lockPath, { waitMs: 80 }),
    /registration is busy for this pane/);
  assert.equal(existsSync(lockPath), true);

  await releaseFileLock(lock);
  assert.equal(existsSync(lockPath), false);
});

test("Linux registration reports an unsupported Node runtime before binding", async () => {
  await assert.rejects(() => acquirePocketLock("/unused.sock", {
    platform: "linux", nodeVersion: "20.7.0",
  }), /requires Node\.js 20\.8\.0 or newer \(running 20\.7\.0\)/);
});

test("file lock fallback identifies an unfinished lock without deleting it", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-file-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "pane.sock");
  const lockPath = `${socketPath}.lock`;
  writeFileSync(lockPath, "", { mode: 0o600 });

  await assert.rejects(() => acquirePocketLock(socketPath, {
    platform: "darwin", waitMs: 0,
  }), (error) => error.message.includes(`owner unknown for lock ${lockPath}`) &&
    error.message.includes("if no Lucid process uses this pane"));
  assert.equal(readFileSync(lockPath, "utf8"), "");
});
