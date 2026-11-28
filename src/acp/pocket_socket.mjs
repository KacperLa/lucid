import fs from "node:fs";
import path from "node:path";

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
