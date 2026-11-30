import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import { permissionToolCallId, permissionView, summarizeRawInput } from "./permissions.mjs";
import { privatePocketSocketPath } from "./pocket_socket.mjs";
import { acquirePocketLock, releasePocketLock } from "./pocket_lock.mjs";

const SAFE_ID = /^[A-Za-z0-9_-]{1,90}$/;
const PROMPT_CHARS = 12_000;
// 12k code units can be 36 KB of UTF-8, and JSON control-character escaping
// doubles that to 72 KB; 2x headroom keeps every legal prompt line under the cap.
const MAX_LINE_BYTES = PROMPT_CHARS * 6 * 2;
const MAX_LOG_BYTES = 6 * 1024 * 1024;
const MAX_LOG_EVENTS = 1200;
const MAX_REQUESTS = 4096;
const clamp = (s, n) => typeof s === "string" ? s.slice(0, n) : "";
const json = (value) => JSON.stringify(value) + "\n";

const CHAT_VERSION = 3;
const CHAT_LINE_BYTES = 400_000;
const CHAT_LARGE_RECORD_BYTES = 8 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 500;
const SOCKET_PROBE = Object.freeze({live:"live", dead:"dead", uncertain:"uncertain"});

// Only a refused or missing socket proves that no listener holds it. A timeout,
// EACCES, or any unexpected error leaves liveness unknown and must be preserved.
export function classifySocketProbe({ connected=false, code=null, isSocket=true }={}) {
  if (connected) return SOCKET_PROBE.live;
  if (!isSocket) return SOCKET_PROBE.uncertain;
  return code === "ECONNREFUSED" || code === "ENOENT" ? SOCKET_PROBE.dead : SOCKET_PROBE.uncertain;
}

function probeSocket(socketPath) {
  return new Promise((resolve) => {
    const socket = net.createConnection({path: socketPath});
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(state);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(classifySocketProbe({code:"ETIMEDOUT"})));
    socket.once("connect", () => finish(classifySocketProbe({connected:true})));
    socket.once("error", (error) => finish(classifySocketProbe({code:error?.code})));
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function sameEntry(a, stat) {
  return stat && stat.dev === a.dev && stat.ino === a.ino;
}

function publicUpdate(update) {
  const kind = update?.sessionUpdate;
  if (kind === "agent_message_chunk") {
    const c = update.content;
    if (c?.type === "text") return { type: "text", text: clamp(c.text, 16000) };
    if (c?.type === "image" && ["image/png","image/jpeg","image/webp"].includes(c.mimeType) &&
        typeof c.data === "string" && c.data.length <= 384000 && /^[A-Za-z0-9+/]+={0,2}$/.test(c.data)) {
      return { type: "image", mimeType: c.mimeType, data: c.data };
    }
    if (c?.type === "image") return { type: "progress", title: "Image unavailable in this preview" };
  }
  if (kind === "tool_call" || kind === "tool_call_update") {
    return { type: "progress", toolId: clamp(update.toolCallId, 128),
      title: clamp(update.title, 400), status: clamp(update.status, 40) };
  }
  if (kind === "plan") {
    return { type: "plan", entries: (Array.isArray(update.entries) ? update.entries : []).slice(0, 20)
      .map((e) => ({ text: clamp(e?.content, 500), status: clamp(e?.status, 40) })) };
  }
  // No hidden reasoning, tool outputs, or filesystem data; the permission
  // `detail` summary is the one deliberate exception for informed approvals.
  return null;
}

export class PocketBridge {
  constructor(host, socketPath) {
    this.host = host;
    this.socketPath = privatePocketSocketPath(socketPath);
    this.sessionMetadata = null;
    this.instance = crypto.randomUUID();
    this.sequence = 0;
    this.log = [];
    this.logBytes = 0;
    this.requests = new Map();
    this.pending = new Map();
    this.toolInputSummaries = new Map();
    this.peers = new Set();
    this.socket = null;
    this.closed = false;
  }

  async listen() {
    const lock = await acquirePocketLock(this.socketPath);
    try {
      try {
        await this.bind();
      } catch (error) {
        if (error.code !== "EADDRINUSE") throw error;
        await this.reclaimStaleSocket();
        await this.bind();
      }
    } finally {
      await releasePocketLock(lock);
    }
    return this.socketPath;
  }

  async bind() {
    const server = net.createServer((socket) => this.accept(socket));
    this.server = server;
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.once("listening", () => {
          // Shrink the pre-chmod window; the 0700 parent dir already guards the path.
          try { fs.chmodSync(this.socketPath, 0o600); }
          catch (error) { server.off("error", reject); reject(error); return; }
          server.off("error", reject);
          resolve();
        });
        server.listen(this.socketPath);
      });
    } catch (error) {
      // The failed attempt never listens; free it before another try.
      await closeServer(server);
      if (this.server === server) this.server = null;
      throw error;
    }
    server.on("error", () => this.close().catch(() => {}));
  }

  // A crashed predecessor leaves its socket file behind, but only proof that no
  // listener holds the same inode justifies removing it.
  async reclaimStaleSocket() {
    let before;
    try { before = fs.lstatSync(this.socketPath); }
    catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    // A crash between bind and chmod can leave an owned socket with a mode
    // other than 0600; the 0700 parent dir makes that leftover safe to reclaim.
    // Liveness is still checked below, so a live socket is never touched.
    privatePocketSocketPath(this.socketPath, {existing: "reclaim"});
    const state = await probeSocket(this.socketPath);
    if (state === SOCKET_PROBE.live) throw new Error("Pocket bridge is already running for this pane");
    if (state !== SOCKET_PROBE.dead) throw new Error("Could not verify the Pocket socket is stale for this pane");
    let after;
    try { after = fs.lstatSync(this.socketPath); }
    catch { throw new Error("Pocket socket changed during reclamation"); }
    if (!after.isSocket() || !sameEntry(before, after)) throw new Error("Pocket socket changed during reclamation");
    fs.unlinkSync(this.socketPath);
  }

  get busy() { return this.host.busy; }

  mirrorUpdate(params) {
    if (params?.sessionId !== this.host.sessionId) return;
    const update = params.update;
    if (this.busy && ["tool_call", "tool_call_update"].includes(update?.sessionUpdate) &&
        typeof update.toolCallId === "string") {
      if (update.sessionUpdate === "tool_call") this.toolInputSummaries.delete(update.toolCallId);
      if (update.rawInput) {
        this.toolInputSummaries.set(update.toolCallId, summarizeRawInput(update.rawInput));
        if (this.toolInputSummaries.size > MAX_LOG_EVENTS) {
          this.toolInputSummaries.delete(this.toolInputSummaries.keys().next().value);
        }
      }
    }
    const event = publicUpdate(update);
    if (event) this.emit(event);
  }

  mirrorPrompt(text, requestId) {
    this.toolInputSummaries.clear();
    this.activeTurnSeq = this.sequence + 1;
    this.emit({ type:"user", id:requestId, text:clamp(text,PROMPT_CHARS) });
  }

  mirrorDone(reason) {
    this.activeTurnSeq = null;
    this.toolInputSummaries.clear();
    this.emit({type:"done",reason:clamp(reason,90) || "end_turn"});
  }

  write(socket, value) {
    if (!socket || socket.destroyed) return false;
    let line = typeof value === "string" ? value : json(value);
    let bytes = Buffer.byteLength(line) - 1; // excluding the trailing newline
    if (bytes > CHAT_LARGE_RECORD_BYTES && ["permission", "pendingPermission"].includes(value?.type)) {
      // Do not send an actionable approval unless the complete prompt fits.
      line = json({type:value.type, seq:value.seq, permissionId:value.permissionId,
        title:"Approval too large to display", description:"Review the full approval in the Lucid terminal.",
        options:[], cancelLabel:value.cancelLabel});
      bytes = Buffer.byteLength(line) - 1;
    }
    const header = bytes > CHAT_LINE_BYTES ? json({type:"largeRecord", bytes}) : "";
    const queueLimit = MAX_LOG_BYTES + 512000 + CHAT_LARGE_RECORD_BYTES;
    if (bytes > CHAT_LARGE_RECORD_BYTES || socket.writableLength + bytes + 1 + Buffer.byteLength(header) > queueLimit) {
      socket.destroy();
      return false;
    }
    if (header) socket.write(header);
    socket.write(line);
    return true;
  }

  emit(event, replay = event) {
    const seq = ++this.sequence;
    const line = json({ ...replay, seq });
    const bytes = Buffer.byteLength(line);
    this.log.push({ seq: this.sequence, line, bytes });
    this.logBytes += bytes;
    while (this.log.length > MAX_LOG_EVENTS || this.logBytes > MAX_LOG_BYTES) this.logBytes -= this.log.shift().bytes;
    this.write(this.socket, replay === event ? line : { ...event, seq });
  }

  accept(socket) {
    if (this.closed || this.peers.size >= 8) { socket.destroy(); return; }
    this.peers.add(socket);
    let buffer = Buffer.alloc(0);
    let authenticated = false;
    const deadline = setTimeout(() => socket.destroy(), 5000);
    socket.on("error", () => {});
    socket.on("close", () => {
      this.peers.delete(socket);
      clearTimeout(deadline);
      if (this.socket === socket) {
        this.socket = null;
        this.host?.scheduleIdleCheck();
      }
    });
    socket.on("data", (data) => {
      for (let start = 0; start < data.length;) {
        const newline = data.indexOf(10, start);
        const end = newline < 0 ? data.length : newline;
        if (buffer.length + end - start > MAX_LINE_BYTES) { socket.destroy(); return; }
        buffer = Buffer.concat([buffer, data.subarray(start, end)]);
        if (newline < 0) return;
        start = newline + 1;
        let msg;
        try { msg = JSON.parse(buffer.toString("utf8")); } catch { socket.destroy(); return; }
        buffer = Buffer.alloc(0);
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) { socket.destroy(); return; }
        if (!authenticated) {
          if (msg.op === "describe" && msg.version === 1) {
            // Discovery neither subscribes nor replaces an active Pocket connection.
            socket.end(json(this.sessionMetadata ?? {type:"error",error:"session_unavailable"}));
            return;
          }
          // Identity check only: paneId/herdrSession are advertised in the
          // filename and describe, and any same-account peer can read them.
          if (msg.op === "hello" && msg.version !== CHAT_VERSION) {
            socket.end(json({type:"error",error:"protocol_version"})); return;
          }
          if (msg.op !== "hello" || !this.sessionMetadata ||
              msg.paneId !== this.sessionMetadata.paneId ||
              (this.sessionMetadata.herdrSession ?? "default") !== (msg.herdrSession ?? "default")) {
            socket.end(json({type:"error",error:"authentication_failed"})); return;
          }
          clearTimeout(deadline);
          authenticated = true;
          this.socket?.destroy();
          this.socket = socket;
          this.host?.scheduleIdleCheck();
          const oldest = this.log[0]?.seq ?? this.sequence + 1;
          const same = msg.instance === this.instance && Number.isSafeInteger(msg.after) && msg.after >= oldest - 1 && msg.after <= this.sequence;
          const after = same ? msg.after : oldest - 1;
          this.write(socket, { type: "hello", version: CHAT_VERSION, paneId:this.sessionMetadata.paneId,
            herdrSession:this.sessionMetadata.herdrSession ?? "default", instance: this.instance, reset: !same,
            truncated: !same && oldest > 1, after, busy: this.busy, canCancelTurn: true, activeTurnSeq: this.activeTurnSeq ?? null });
          for (const {view} of this.pending.values()) {
            if (!this.write(socket, {...view, type:"pendingPermission"})) return;
          }
          for (const e of this.log) if (e.seq > after && !this.write(socket, e.line)) return;
          this.write(socket, {type: "synced", seq: this.sequence});
        } else if (this.socket === socket) {
          this.receive(socket, msg);
        }
      }
    });
  }

  receive(socket, msg) {
    const id = msg.id;
    const reply = (ok, error) => this.write(socket, { type: "ack", id, ok, error });
    if (typeof id !== "string" || !SAFE_ID.test(id) || msg.instance !== this.instance) return reply(false, "wrong_session");
    if (msg.op === "prompt") {
      if (typeof msg.text !== "string" || !msg.text.trim() || msg.text.length > PROMPT_CHARS) return reply(false, "invalid_prompt");
      const hash = crypto.createHash("sha256").update(msg.text).digest("hex");
      const previous = this.requests.get(id);
      if (previous) return reply(previous === hash, previous === hash ? undefined : "request_id_reused");
      if (this.busy) return reply(false, "turn_running");
      if (this.host && (!this.host.sessionId || this.host.shuttingDown || this.host.openingSession)) return reply(false,"session_unavailable");
      if (this.requests.size >= MAX_REQUESTS) return reply(false, "session_limit");
      this.requests.set(id, hash);
      reply(true);
      this.host.runHostedPrompt(this.host.sessionId,[{type:"text",text:msg.text}],{text:msg.text,pocketRequestId:id});
    } else if (msg.op === "cancelTurn") {
      if (!this.busy || !Number.isSafeInteger(msg.turnSeq) || msg.turnSeq !== this.activeTurnSeq) {
        return reply(false, "turn_not_active");
      }
      const ok = this.host.cancelPocketTurn();
      return reply(ok, ok ? undefined : "session_unavailable");
    } else if (msg.op === "permission") {
      const entry = this.pending.get(msg.permissionId);
      if (!entry) return reply(false, "permission_closed");
      if (msg.cancel !== true && !entry.view.options.some((p) => p.id === msg.optionId)) return reply(false, "invalid_option");
      const ok=this.host.resolveHostedPermission(msg.permissionId,msg.optionId,msg.cancel===true);
      return reply(ok,ok?undefined:"permission_closed");
    } else reply(false, "unknown_operation");
  }

  permissionSnapshot(params) {
    return permissionView(params, this.toolInputSummaries.get(permissionToolCallId(params)));
  }

  permission(request, sharedId = null, snapshot) {
    const p = request?.params ?? {};
    if (p.sessionId != null && p.sessionId !== this.host.sessionId) return;
    const view = {type:"permission", permissionId:sharedId,
      ...(snapshot ?? this.permissionSnapshot(p))};
    this.pending.set(sharedId, {view});
    // Keep live prompt details out of replay, without changing the card.
    this.emit(view, {type:"permission", permissionId:sharedId});
  }

  mirrorPermissionResolved(id,optionId,cancelled) {
    if (!this.pending.delete(id)) return;
    this.emit({type:"permissionResolved",permissionId:id,optionId,cancelled});
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.peers) socket.destroy();
    if (this.server?.listening) await new Promise((resolve) => this.server.close(resolve));
    this.pending.clear();
    this.toolInputSummaries.clear();
  }
}
