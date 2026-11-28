import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const LOCK_POLL_MS = 50;
const LOCK_WAIT_MS = 3000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

function closeServer(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

const abstractPlatforms = new Set(["linux", "android"]);

// One kernel-owned lock per pane. The name carries the uid (users cannot
// collide) and the socket basename (panes do not serialize each other); the
// path hash keeps identical basenames in different registry roots apart.
export function abstractLockAddress(socketPath) {
  if (typeof process.getuid !== "function") throw new Error("Pocket socket locking requires a Unix account");
  const digest = crypto.createHash("sha256").update(path.resolve(socketPath)).digest("hex").slice(0, 16);
  const address = `\0lucid-pocket-lock-${process.getuid()}-${path.basename(socketPath)}-${digest}`;
  if (Buffer.byteLength(address) > 107) throw new Error("Pocket lock address is too long");
  return address;
}

async function listenAbstract(address) {
  const server = net.createServer((socket) => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ path: address }, () => {
        server.off("error", reject);
        resolve();
      });
    });
    return server;
  } catch (error) {
    await closeServer(server);
    throw error;
  }
}

async function acquireAbstractLock(socketPath, waitMs) {
  const address = abstractLockAddress(socketPath);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return { kind: "abstract", address, server: await listenAbstract(address) };
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      if (Date.now() >= deadline) throw new Error("Pocket bridge registration is busy for this pane");
      await sleep(LOCK_POLL_MS);
    }
  }
}

function readFileLock(lockPath) {
  let text;
  try { text = fs.readFileSync(lockPath, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  const match = /^([0-9a-f]{32}) (\d+)\n?$/.exec(text);
  return match ? { token: match[1], pid: Number(match[2]) } : null;
}

// Fallback for platforms without abstract sockets (macOS, Windows). A token
// identifies the owner, and only the exact token we wrote is ever removed.
// Stale locks are not reclaimed: deleting one could race with a new owner, so
// a dead holder is reported with the path for manual recovery instead.
export async function acquireFileLock(lockPath, { waitMs = LOCK_WAIT_MS } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let fd;
    try { fd = fs.openSync(lockPath, "wx", 0o600); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if (fd !== undefined) {
      const lock = { kind: "file", path: lockPath, token: crypto.randomBytes(16).toString("hex"), pid: process.pid };
      let failure = null;
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeSync(fd, `${lock.token} ${lock.pid}\n`);
        fs.fsyncSync(fd);
      } catch (error) { failure = error; }
      finally { fs.closeSync(fd); }
      if (failure) {
        await releaseFileLock(lock);
        throw failure;
      }
      return lock;
    }
    const held = readFileLock(lockPath);
    if (Date.now() >= deadline) {
      if (held && !processIsAlive(held.pid)) {
        throw new Error(`Pocket bridge registration is busy for this pane: stale lock ${lockPath} ` +
          `(pid ${held.pid} is not running); remove that file if no Lucid process uses this pane`);
      }
      if (held) {
        throw new Error(`Pocket bridge registration is busy for this pane: lock ${lockPath} is held by pid ${held.pid}`);
      }
      throw new Error(`Pocket bridge registration is busy for this pane: owner unknown for lock ${lockPath}; ` +
        "if no Lucid process uses this pane, remove that file and restart Lucid");
    }
    await sleep(LOCK_POLL_MS);
  }
}

export async function releaseFileLock(lock) {
  if (!lock?.path) return;
  const held = readFileLock(lock.path);
  // Never remove a lock whose token we did not write, whatever its inode says.
  if (held?.token !== lock.token) return;
  try { fs.unlinkSync(lock.path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

export async function acquirePocketLock(socketPath, {
  platform = process.platform, nodeVersion = process.versions.node, waitMs = LOCK_WAIT_MS,
} = {}) {
  if (!abstractPlatforms.has(platform)) return acquireFileLock(`${socketPath}.lock`, { waitMs });
  const [major, minor] = nodeVersion.split(".").map(Number);
  if (!(major > 20 || (major === 20 && minor >= 8))) {
    throw new Error(`Pocket chat on ${platform} requires Node.js 20.8.0 or newer (running ${nodeVersion})`);
  }
  return acquireAbstractLock(socketPath, waitMs);
}

export async function releasePocketLock(lock) {
  if (!lock) return;
  if (lock.kind === "abstract") return closeServer(lock.server);
  return releaseFileLock(lock);
}
