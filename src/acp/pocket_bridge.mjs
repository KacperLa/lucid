import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import { PERMISSION_COMMAND_FIELDS, permissionCommand } from "./permissions.mjs";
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
export const MAX_PENDING_PERMISSIONS = 8;
const PERMISSION_UNAVAILABLE_TOOL = "pocket-permission";
const PERMISSION_UNAVAILABLE_TITLE = "Approval needs the Lucid terminal";
const DETAIL_CHARS = 1000;
const DETAIL_PATHS = 4;
const DETAIL_PATH_CHARS = 200;
// Read approvals expose paths only; Bash uses its own narrowly scoped parser.
const DETAIL_PATH_KEYS = ["path", "file_path", "filePath", "filename", "file", "directory", "dir", "cwd"];
const PREVIEW_KINDS = new Set(["read", "think"]);
const clamp = (s, n) => typeof s === "string" ? s.slice(0, n) : "";
const json = (value) => JSON.stringify(value) + "\n";

function previewPaths(toolCall) {
  const candidates = [];
  if (Array.isArray(toolCall?.locations)) {
    for (const location of toolCall.locations) candidates.push(location?.path);
  }
  const raw = toolCall?.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const key of DETAIL_PATH_KEYS) candidates.push(raw[key]);
  }
  const paths = [];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    if (!paths.includes(candidate)) paths.push(candidate);
  }
  return paths;
}

// Use structured ACP command fields, never guessed text from a tool title.
const BASH_CWD_FIELDS = ["Cwd", "cwd", "workdir", "workDir"];
const BASH_INPUT_KEYS = new Set([...PERMISSION_COMMAND_FIELDS, ...BASH_CWD_FIELDS, "description", "Description", "timeout", "timeout_ms", "Timeout"]);
const BASH_COMMAND_MAX = 8000;
const BASH_CWD_MAX = 1024;
const MAX_SHELL_PREVIEWS = 64;
function exactDisplayText(value, limit, multiline = false) {
  return typeof value === "string" && value.trim() !== "" && value.length <= limit &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(multiline ? value.replaceAll("\n", "") : value);
}

function bashApproval(toolCall, sessionCwd) {
  const raw = toolCall?.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (toolCall.content != null && (!Array.isArray(toolCall.content) || toolCall.content.length)) return null;
  const isShellName = (value) => typeof value === "string" &&
    /^(bash|shell|run_command|exec_command)$/i.test(value);
  const namedShell = isShellName(toolCall.name) || isShellName(toolCall.title);
  if (!(toolCall.kind === "execute" ||
      ((toolCall.kind === "other" || !toolCall.kind) && namedShell))) return null;
  const command = permissionCommand(raw);
  if (!exactDisplayText(command, BASH_COMMAND_MAX, true) ||
      Object.keys(raw).some((key) => !BASH_INPUT_KEYS.has(key)) ||
      PERMISSION_COMMAND_FIELDS.some((key) => raw[key] != null && raw[key] !== command)) return null;
  const explicitCwd = BASH_CWD_FIELDS.map((key) => raw[key]).find((value) => value != null);
  if (BASH_CWD_FIELDS.some((key) => raw[key] != null && raw[key] !== explicitCwd)) return null;
  const child = toolCall._meta?.["opencode/child-session"];
  const locations = toolCall.locations;
  if (locations != null && (!Array.isArray(locations) || locations.length > 1)) return null;
  const location = locations?.[0]?.path;
  if (location != null && (!exactDisplayText(location, BASH_CWD_MAX) || !location.startsWith("/"))) return null;
  if (location != null && explicitCwd != null && explicitCwd !== location) return null;
  const cwd = explicitCwd ?? location ?? (child ? null : sessionCwd);
  // Do not guess what a relative workdir means.
  if (!exactDisplayText(cwd, BASH_CWD_MAX) || !cwd.startsWith("/")) return null;
  return {command, cwd};
}

// Conservative view of a tool call for the phone approval surface.
export function summarizePermissionInput(toolCall, sessionCwd = null) {
  const shell = bashApproval(toolCall, sessionCwd);
  if (shell) return { unavailable: false, detail: "Bash command", shell };
  const kind = typeof toolCall?.kind === "string" && toolCall.kind ? clamp(toolCall.kind, 60) : "unknown";
  if (!PREVIEW_KINDS.has(kind)) {
    return { unavailable: true, reason: `${kind} actions need terminal review` };
  }
  if (kind === "think") return { unavailable: false, detail: "kind: think" };
  const paths = previewPaths(toolCall);
  if (!paths.length) return { unavailable: true, reason: "No file path was provided" };
  if (paths.length > DETAIL_PATHS) return { unavailable: true, reason: "Too many files to summarise" };
  if (paths.some((p) => p.length > DETAIL_PATH_CHARS)) {
    return { unavailable: true, reason: "A file path is too long to summarise" };
  }
  return { unavailable: false, detail: clamp(`kind: ${kind}\npaths: ${paths.join(", ")}`, DETAIL_CHARS) };
}

function permissionUnavailable(reason) {
  return {
    type: "progress",
    toolId: PERMISSION_UNAVAILABLE_TOOL,
    title: PERMISSION_UNAVAILABLE_TITLE,
    status: clamp(reason || "Review this action in the Lucid terminal", 400),
  };
}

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
    this.shellPreviews = new Map();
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
        typeof update.toolCallId === "string" && update.toolCallId.length <= 128) {
      const id = update.toolCallId;
      if (update.sessionUpdate === "tool_call" || ["completed","failed"].includes(update.status)) {
        this.shellPreviews.delete(id);
      }
      if (!["completed","failed"].includes(update.status) && update.rawInput != null) {
        const shell = bashApproval(update, this.host.pocketSessionCwd);
        this.shellPreviews.delete(id);
        if (shell) {
          this.shellPreviews.set(id, { shell, rawInput: update.rawInput, kind: update.kind, name: update.name });
          if (this.shellPreviews.size > MAX_SHELL_PREVIEWS) this.shellPreviews.delete(this.shellPreviews.keys().next().value);
        }
      }
    }
    const event = publicUpdate(update);
    if (event) this.emit(event);
  }

  mirrorPrompt(text, requestId) {
    this.shellPreviews.clear();
    this.activeTurnSeq = this.sequence + 1;
    this.emit({ type:"user", id:requestId, text:clamp(text,PROMPT_CHARS) });
  }

  mirrorDone(reason) {
    this.activeTurnSeq = null;
    this.shellPreviews.clear();
    this.emit({type:"done",reason:clamp(reason,90) || "end_turn"});
  }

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

  emit(event, replay = event) {
    const seq = ++this.sequence;
    const line = json({ ...replay, seq });
    const bytes = Buffer.byteLength(line);
    this.log.push({ seq: this.sequence, line, bytes });
    this.logBytes += bytes;
    while (this.log.length > MAX_LOG_EVENTS || this.logBytes > MAX_LOG_BYTES) this.logBytes -= this.log.shift().bytes;
    this.write(this.socket, replay === event ? line : json({ ...event, seq }));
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
          if (msg.op !== "hello" || msg.version !== 1 || !this.sessionMetadata ||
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
          this.write(socket, { type: "hello", version: 1, paneId:this.sessionMetadata.paneId,
            herdrSession:this.sessionMetadata.herdrSession ?? "default", instance: this.instance, reset: !same,
            truncated: !same && oldest > 1, after, busy: this.busy, canCancelTurn: true, activeTurnSeq: this.activeTurnSeq ?? null,
            pending: [...this.pending.values()].map((p) => p.view) });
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

  permission(request, sharedId = null) {
    const p = request.params;
    if (!this.busy || p?.sessionId !== this.host.sessionId) return;
    if (this.pending.size >= MAX_PENDING_PERMISSIONS) {
      this.emit(permissionUnavailable("Too many approvals are pending"));
      return;
    }
    const options = (Array.isArray(p.options) ? p.options : []).slice(0, 24)
      .filter((item) => item && typeof item.optionId === "string" && item.optionId.length <= 128 &&
        ["allow_once", "reject_once"].includes(item.kind))
      .map((item) => ({ id: item.optionId, name: clamp(item.name, 160), kind: item.kind }));
    if (!options.length) {
      this.emit(permissionUnavailable("No one-time approval option was offered"));
      return;
    }
    if (new Set(options.map(x => x.id)).size !== options.length) {
      this.emit(permissionUnavailable("Duplicate approval options"));
      return;
    }
    // Like the terminal, match earlier provided inputs by tool-call ID when
    // the permission contains no input. Never override conflicting inputs.
    const call = p.toolCall;
    const prior = this.shellPreviews.get(call?.toolCallId);
    const raw = call?.rawInput;
    const inputMissing = raw == null || (typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0);
    let preview = summarizePermissionInput(call, this.host.pocketSessionCwd);
    if (preview.unavailable && prior && inputMissing) {
      const recovered = bashApproval({
        ...call, kind: call.kind || prior.kind, name: call.name || prior.name,
        rawInput: prior.rawInput, locations: call.locations?.length ? call.locations : [{path:prior.shell.cwd}],
      }, this.host.pocketSessionCwd);
      if (recovered) preview = {unavailable:false, shell:recovered};
    }
    if (preview.unavailable) {
      this.emit(permissionUnavailable(preview.reason));
      return;
    }
    const id = sharedId;
    const view = { type: "permission", permissionId: id,
      title: preview.shell ? "Bash command" : clamp(p.toolCall?.title, 500) || "Tool permission",
      detail: preview.shell ? "" : preview.detail,
      options: preview.shell ? options.map(({id, kind}) => ({id, kind})) : options };
    const pending = preview.shell ? { ...view, shell: preview.shell } : view;
    this.pending.set(id, { view: pending });
    // Keep the command and working directory out of the replay journal.
    this.emit(pending, view);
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
    this.shellPreviews.clear();
  }
}
