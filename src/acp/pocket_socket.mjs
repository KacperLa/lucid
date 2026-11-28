import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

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
    if (!entry.isSocket() || entry.uid !== uid || (entry.mode & 0o777) !== 0o600) {
      throw new Error("Unsafe Pocket socket");
    }
  }
  return socket;
}

export const validPocketPane = (value) => typeof value === "string" && /^[A-Za-z0-9]{1,40}:p[A-Za-z0-9]{1,40}$/.test(value);


export const pocketRegistryDir = () => path.join(os.homedir(), ".lucid-pocket");
export const isPocketSocketName = (name) => /^pocket-[0-9a-f]{20}\.sock$/.test(name);

export function makePocketSocketPath(hostId, root = pocketRegistryDir()) {
  try { fs.mkdirSync(root,{mode:0o700}); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const name = crypto.createHash("sha256").update(hostId).digest("hex").slice(0,20);
  return privatePocketSocketPath(path.join(root,`pocket-${name}.sock`));
}
