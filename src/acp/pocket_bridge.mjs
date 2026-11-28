import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import { privatePocketSocketPath } from "./pocket_socket.mjs";

const SAFE_ID = /^[A-Za-z0-9_-]{1,90}$/;
const TOKEN = /^[0-9a-f]{64}$/;
const MAX_INPUT = 20_000;
const MAX_LOG_BYTES = 6 * 1024 * 1024;
const MAX_LOG_EVENTS = 1200;
const MAX_REQUESTS = 4096;
const clamp = (s, n) => typeof s === "string" ? s.slice(0, n) : "";
const json = (value) => JSON.stringify(value) + "\n";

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
  return null; // No hidden reasoning, tool inputs/outputs, or filesystem data.
}

export class PocketBridge {
  constructor(acp, token, port = 8788, host = null, socketPath = null) {
    if (socketPath ? (!host || token !== null) : (typeof token !== "string" || !TOKEN.test(token) ||
        !Number.isInteger(port) || port < 0 || port > 65535)) throw new Error("Invalid bridge settings");
    this.socketPath = socketPath === null ? null : privatePocketSocketPath(socketPath);
    this.sessionMetadata = null;
    this.acp = acp;
    this.host = host;
    this.token = this.socketPath ? null : Buffer.from(token, "ascii");
    this.port = port;
    this.instance = crypto.randomUUID();
    this.sequence = 0;
    this.log = [];
    this.logBytes = 0;
    this.requests = new Map();
    this.pending = new Map();
    this.peers = new Set();
    this.socket = null;
    this.sessionId = "";
    this.running = false;
    this.closed = false;
    if (!acp) return;
    acp.on("sessionUpdate", ({ sessionId, update } = {}) => {
      if (sessionId !== this.sessionId || !this.sessionId) return;
      const event = publicUpdate(update);
      if (event) this.emit(event);
    });
    acp.on("permissionRequest", (request) => this.permission(request));
    acp.on("disconnect", () => { this.close().catch(() => {}); });
  }

  async start(cwd) {
    try {
      const init = await this.acp.start();
      if (init?.protocolVersion !== 1) throw new Error("Lucid Pocket preview requires an ACP v1 agent");
      const created = await this.acp.createSession(cwd);
      if (this.closed || typeof created?.sessionId !== "string" || !created.sessionId) throw new Error("No ACP session was created");
      this.sessionId = created.sessionId;
      return await this.listen();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async listen() {
    this.server = net.createServer((socket) => this.accept(socket));
    const address = this.socketPath || { host: "127.0.0.1", port: this.port };
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(address, () => {
        this.server.off("error", reject);
        this.server.on("error", () => this.close().catch(() => {}));
        resolve();
      });
    });
    if (this.socketPath) {
      try { fs.chmodSync(this.socketPath, 0o600); }
      catch (error) { await this.close(); throw error; }
      return this.socketPath;
    }
    return this.server.address().port;
  }

  get busy() { return this.host ? this.host.busy : this.running; }

  mirrorUpdate(params) {
    if (params?.sessionId !== this.host.sessionId) return;
    const event = publicUpdate(params.update);
    if (event) this.emit(event);
  }

  mirrorPrompt(text, requestId) {
    this.emit({ type:"user", id:requestId, text:clamp(text,12000) });
  }

  mirrorDone(reason) { this.emit({type:"done",reason:clamp(reason,90) || "end_turn"}); }

  write(socket, value) {
    if (!socket || socket.destroyed) return false;
    const line = typeof value === "string" ? value : json(value);
    if (socket.writableLength + Buffer.byteLength(line) > MAX_LOG_BYTES + 512000) {
      socket.destroy();
      return false;
    }
    socket.write(line);
    return true;
  }

  emit(event) {
    const line = json({ ...event, seq: ++this.sequence });
    const bytes = Buffer.byteLength(line);
    this.log.push({ seq: this.sequence, line, bytes });
    this.logBytes += bytes;
    while (this.log.length > MAX_LOG_EVENTS || this.logBytes > MAX_LOG_BYTES) this.logBytes -= this.log.shift().bytes;
    this.write(this.socket, line);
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
        if (buffer.length + end - start > MAX_INPUT) { socket.destroy(); return; }
        buffer = Buffer.concat([buffer, data.subarray(start, end)]);
        if (newline < 0) return;
        start = newline + 1;
        let msg;
        try { msg = JSON.parse(buffer.toString("utf8")); } catch { socket.destroy(); return; }
        buffer = Buffer.alloc(0);
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) { socket.destroy(); return; }
        if (!authenticated) {
          if (this.socketPath && msg.op === "describe" && msg.version === 1) {
            // Discovery neither subscribes nor replaces an active Pocket connection.
            socket.end(json(this.sessionMetadata ?? {type:"error",error:"session_unavailable"}));
            return;
          }
          const validAccess = this.socketPath
            ? this.sessionMetadata !== null && msg.paneId === this.sessionMetadata.paneId
            : typeof msg.token === "string" && TOKEN.test(msg.token) &&
                crypto.timingSafeEqual(Buffer.from(msg.token, "ascii"), this.token);
          if (msg.op !== "hello" || msg.version !== 1 || !validAccess) {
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
          this.write(socket, { type: "hello", version: 1, instance: this.instance, reset: !same,
            truncated: !same && oldest > 1, after, busy: this.busy, pending: [...this.pending.values()].map((p) => p.view) });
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
      if (typeof msg.text !== "string" || !msg.text.trim() || msg.text.length > 12000) return reply(false, "invalid_prompt");
      const hash = crypto.createHash("sha256").update(msg.text).digest("hex");
      const previous = this.requests.get(id);
      if (previous) return reply(previous === hash, previous === hash ? undefined : "request_id_reused");
      if (this.busy) return reply(false, "turn_running");
      if (this.host && (!this.host.sessionId || this.host.shuttingDown || this.host.openingSession)) return reply(false,"session_unavailable");
      if (this.requests.size >= MAX_REQUESTS) return reply(false, "session_limit");
      this.requests.set(id, hash);
      reply(true);
      if (this.host) {
        this.host.runHostedPrompt(this.host.sessionId,[{type:"text",text:msg.text}],{text:msg.text,pocketRequestId:id});
      } else {
        this.running = true;
        this.emit({ type: "user", id, text: msg.text });
        this.run(msg.text);
      }
    } else if (msg.op === "permission") {
      const entry = this.pending.get(msg.permissionId);
      if (!entry) return reply(false, "permission_closed");
      if (msg.cancel !== true && !entry.view.options.some((p) => p.id === msg.optionId)) return reply(false, "invalid_option");
      if (this.host) {
        const ok=this.host.resolveHostedPermission(msg.permissionId,msg.optionId,msg.cancel===true);
        return reply(ok,ok?undefined:"permission_closed");
      }
      this.pending.delete(msg.permissionId);
      clearTimeout(entry.timer);
      if (msg.cancel === true) entry.request.cancel();
      else entry.request.selectOption(msg.optionId);
      this.emit({ type: "permissionResolved", permissionId: msg.permissionId, cancelled: msg.cancel === true,
        optionId: msg.cancel === true ? undefined : msg.optionId });
      reply(true);
    } else reply(false, "unknown_operation");
  }

  async run(text) {
    try {
      const result = await this.acp.sendPrompt(this.sessionId, [{ type: "text", text }]);
      if (!this.closed) this.emit({ type: "done", reason: clamp(result?.stopReason, 90) || "end_turn" });
    } catch {
      if (!this.closed) this.emit({ type: "done", reason: "agent_error" });
    } finally {
      this.running = false;
    }
  }

  permission(request, sharedId = null) {
    const p = request.params;
    if (!this.busy || p?.sessionId !== (this.host?.sessionId || this.sessionId) || this.pending.size >= 8) {
      if(!this.host) request.cancel();
      return;
    }
    const options = (Array.isArray(p.options) ? p.options : []).slice(0, 24)
      .filter((item) => item && typeof item.optionId === "string" && item.optionId.length <= 128 &&
        ["allow_once", "reject_once"].includes(item.kind))
      .map((item) => ({ id: item.optionId, name: clamp(item.name, 160), kind: item.kind }));
    if (!options.length || new Set(options.map(x => x.id)).size !== options.length) {
      if(!this.host) request.cancel();
      return;
    }
    const id = sharedId || crypto.randomUUID();
    const view = { type: "permission", permissionId: id, title: clamp(p.toolCall?.title, 500) || "Tool permission", options };
    const timer = this.host ? null : setTimeout(() => {
      if (!this.pending.delete(id)) return;
      request.cancel();
      this.emit({type:"permissionResolved", permissionId:id, cancelled:true});
    }, 10 * 60 * 1000);
    timer?.unref();
    this.pending.set(id, { request, view, timer });
    this.emit(view);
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
    for (const { request, timer } of this.pending.values()) { clearTimeout(timer); if(!this.host) request.cancel(); }
    this.pending.clear();
    if (this.acp) await this.acp.stop(this.sessionId).catch(() => {});
    this.token?.fill(0);
  }
}
