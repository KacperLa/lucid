import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

// Trust boundary: the 0700 registry directory and 0600 socket admit any process
// running as this Unix account. The hello paneId/herdrSession are session
// identifiers (also visible via the filename and describe), not credentials;
// same-UID callers cannot be separated, so there is deliberately no token.
// The directory is the access boundary even during bind, before chmod on the socket.
export function privatePocketSocketPath(value, { existing = false } = {}) {
  if (!value || typeof process.getuid !== "function") throw new Error("Pocket sockets require a Unix account");
  const uid = process.getuid();
  const requested = path.resolve(value);
  const parent = path.dirname(requested);
  const privateDir = fs.lstatSync(parent);
  if (!privateDir.isDirectory() || privateDir.uid !== uid || (privateDir.mode & 0o777) !== 0o700) {
    throw new Error("Pocket socket needs a private, owned directory (chmod 700)");
  }
  const dir = fs.realpathSync(parent);
  // Do not trust a path an unrelated user could swap out from above that directory.
  for (let current = path.dirname(dir); ; current = path.dirname(current)) {
    const entry = fs.statSync(current);
    if ((entry.uid !== uid && entry.uid !== 0) ||
        ((entry.mode & 0o022) !== 0 && (entry.mode & 0o1000) === 0)) {
      throw new Error("Pocket socket directory has an unsafe parent");
    }
    if (current === path.dirname(current)) break;
  }
  const socket = path.join(dir, path.basename(requested));
  if (Buffer.byteLength(socket) > 103) throw new Error("Pocket socket path is too long");
  if (existing) {
    const entry = fs.lstatSync(socket);
    // Reclaim tolerates a non-0600 mode because the 0700 parent already guards
    // the path; live sockets elsewhere still require exactly 0600.
    const mode = existing === "reclaim" ? null : (entry.mode & 0o777);
    if (!entry.isSocket() || entry.uid !== uid || (mode !== null && mode !== 0o600)) {
      throw new Error("Unsafe Pocket socket");
    }
  }
  return socket;
}

export const validPocketPane = (value) => typeof value === "string" && /^[A-Za-z0-9]{1,40}:p[A-Za-z0-9]{1,40}$/.test(value);


// Pocket resolves it from the account's passwd home (what SFTP reports), not $HOME.
export const pocketRegistryDir = () => path.join(os.userInfo().homedir, ".lucid-pocket");
export const isPocketSocketName = (name) => /^p2-[0-9a-f]{20}\.sock$/.test(name);
const hash = (value) => crypto.createHash("sha256").update(value,"utf8").digest("hex");

export function normalizePocketHerdrSession(value) {
  if (value === undefined || value === null || value === "" || value === "default") return "default";
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(value) ||
      value === "." || value === ".." || value.startsWith("-")) throw new Error("Invalid Herdr session");
  return value;
}

export function pocketPaneIndex(herdrSession,paneId) {
  if (!validPocketPane(paneId)) throw new Error("Invalid Herdr pane");
  return hash(`lucid-pocket-v2\0${normalizePocketHerdrSession(herdrSession)}\0${paneId}`).slice(0,20);
}

export function makePocketSocketPath(paneId, herdrSession, root = pocketRegistryDir()) {
  try { fs.mkdirSync(root,{mode:0o700}); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  // One deterministic name per pane; a later launch takes over a stale socket.
  return privatePocketSocketPath(path.join(root,`p2-${pocketPaneIndex(herdrSession,paneId)}.sock`));
}
