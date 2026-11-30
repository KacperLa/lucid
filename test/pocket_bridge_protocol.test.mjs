import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionHost } from "../src/acp/host.mjs";
import { PocketBridge } from "../src/acp/pocket_bridge.mjs";

const PANE_ID = "w1:p2";
const SESSION_ID = "session-1";
// The bridge retains MAX_LOG_EVENTS (1200); one more forces a dropped event.
const LOG_EVENTS = 1201;

function fakeSocket() {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.writableLength = 0;
  socket.replies = [];
  socket.write = (line) => { socket.replies.push(JSON.parse(line)); return true; };
  socket.end = (line) => { socket.replies.push(JSON.parse(line)); };
  socket.destroy = () => { socket.destroyed = true; socket.emit("close"); };
  return socket;
}

function harness(t, { busy = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-pocket-protocol-"));
  const resolved = [];
  const host = {
    busy,
    sessionId: SESSION_ID,
    shuttingDown: false,
    openingSession: false,
    scheduleIdleCheck() {},
    resolveHostedPermission(permissionId, optionId, cancelled) {
      resolved.push({ permissionId, optionId, cancelled });
      return true;
    },
  };
  const bridge = new PocketBridge(host, path.join(dir, "pocket.sock"));
  bridge.sessionMetadata = { version: 1, paneId: PANE_ID, label: "Mock ACP" };
  t.after(async () => {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { bridge, host, resolved };
}

function firstReply(bridge, payload) {
  const socket = fakeSocket();
  bridge.accept(socket);
  socket.emit("data", Buffer.from(JSON.stringify(payload) + "\n"));
  socket.destroy();
  return socket.replies;
}

const lastEvent = (bridge) => JSON.parse(bridge.log.at(-1).line);

const ALL_OPTION_KINDS = [
  { optionId: "once-allow", name: "Allow once", kind: "allow_once" },
  { optionId: "once-reject", name: "Reject once", kind: "reject_once" },
  { optionId: "always-allow", name: "Always allow", kind: "allow_always" },
  { optionId: "always-reject", name: "Always reject", kind: "reject_always" },
];

function permissionRequest(options = ALL_OPTION_KINDS) {
  return { params: { sessionId: SESSION_ID, options,
    toolCall: { title: "Run command", kind: "read", locations: [{ path: "/work/app.mjs" }] } } };
}

test("permissions preserve all Lucid options and keep the replay record private", (t) => {
  const { bridge } = harness(t);
  bridge.permission(permissionRequest(), "perm-1");
  assert.deepEqual(bridge.pending.get("perm-1").view.options,
    ALL_OPTION_KINDS.map(({optionId, name, kind}) => ({id:optionId, name, kind})));
  assert.deepEqual(lastEvent(bridge), {type:"permission", permissionId:"perm-1", seq:1});
});

test("Pocket forwards a Lucid option unchanged but rejects an ID not offered", (t) => {
  const { bridge, resolved } = harness(t);
  bridge.permission(permissionRequest(), "perm-1");
  const socket = fakeSocket();
  const instance = bridge.instance;
  bridge.receive(socket, {op:"permission", id:"bad", instance, permissionId:"perm-1", optionId:"not-offered"});
  assert.deepEqual(socket.replies[0], {type:"ack", id:"bad", ok:false, error:"invalid_option"});
  assert.deepEqual(resolved, []);
  bridge.receive(socket, {op:"permission", id:"good", instance, permissionId:"perm-1", optionId:"always-allow"});
  assert.deepEqual(socket.replies[1], {type:"ack", id:"good", ok:true});
  assert.deepEqual(resolved, [{permissionId:"perm-1", optionId:"always-allow", cancelled:false}]);
});

test("agent images map to image events only for supported base64 mime types", (t) => {
  const { bridge } = harness(t, { busy: false });
  const chunk = (mimeType, data = "aGVsbG8=") => ({
    sessionId: SESSION_ID,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType, data } },
  });

  for (const mimeType of ["image/png", "image/jpeg", "image/webp"]) {
    bridge.mirrorUpdate(chunk(mimeType));
    assert.deepEqual(lastEvent(bridge), {
      type: "image", mimeType, data: "aGVsbG8=", seq: bridge.sequence,
    });
  }

  bridge.mirrorUpdate(chunk("image/gif"));
  assert.deepEqual(lastEvent(bridge), {
    type: "progress", title: "Image unavailable in this preview", seq: bridge.sequence,
  });

  bridge.mirrorUpdate(chunk("image/png", "not base64!"));
  assert.deepEqual(lastEvent(bridge), {
    type: "progress", title: "Image unavailable in this preview", seq: bridge.sequence,
  });
});

test("plan entries are sliced and clamped into text and status", (t) => {
  const { bridge } = harness(t, { busy: false });
  const entries = Array.from({ length: 25 }, (_, i) => ({
    content: `entry-${i}-` + "x".repeat(600),
    status: "s".repeat(60),
  }));

  bridge.mirrorUpdate({ sessionId: SESSION_ID, update: { sessionUpdate: "plan", entries } });

  const event = lastEvent(bridge);
  assert.equal(event.type, "plan");
  assert.equal(event.entries.length, 20);
  for (const [i, entry] of event.entries.entries()) {
    assert.deepEqual(Object.keys(entry).sort(), ["status", "text"]);
    assert.equal(entry.text, entries[i].content.slice(0, 500));
    assert.equal(entry.status, entries[i].status.slice(0, 40));
  }
});

test("hello resets a foreign instance and replays only the retained log", (t) => {
  const { bridge } = harness(t, { busy: false });
  for (let i = 0; i < LOG_EVENTS; i++) bridge.emit({ type: "text", text: `event-${i}` });
  const oldest = bridge.log[0].seq;
  assert.ok(oldest > 1, "history was genuinely truncated");

  const [reset] = firstReply(bridge, {
    op: "hello", version: 3, paneId: PANE_ID, instance: "foreign-instance",
  });

  assert.equal(reset.type, "hello");
  assert.equal(reset.reset, true);
  assert.equal(reset.truncated, true);
  assert.equal(reset.after, oldest - 1);
});

test("hello resumes a matching instance from a valid after cursor", (t) => {
  const { bridge } = harness(t, { busy: false });
  for (let i = 0; i < LOG_EVENTS; i++) bridge.emit({ type: "text", text: `event-${i}` });

  const [resumed] = firstReply(bridge, {
    op: "hello", version: 3, paneId: PANE_ID, instance: bridge.instance, after: bridge.sequence,
  });

  assert.equal(resumed.reset, false);
  assert.equal(resumed.truncated, false);
  assert.equal(resumed.after, bridge.sequence);
  assert.equal(resumed.busy, false);
});

test("Pocket cancels exactly the active turn and reuses the same ACP connection", { timeout: 5000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-pocket-stop-"));
  const fixture = fileURLToPath(new URL("./fixtures/pocket_agent.mjs", import.meta.url));
  const host = new SessionHost({
    hostId: "stop-test", bgDir: dir, cwd: dir, socketPath: path.join(dir, "host.sock"),
    launchSpec: { name: "Mock ACP", command: process.execPath, args: [fixture] },
  });
  const bridge = new PocketBridge(host, path.join(dir, "pocket.sock"));
  host.pocket = bridge;
  bridge.sessionMetadata = { version: 1, paneId: PANE_ID, label: "Mock ACP" };
  const socket = fakeSocket();
  t.after(async () => {
    clearTimeout(host.idleTimer);
    clearTimeout(host.metaDirtyTimer);
    host.shuttingDown = true;
    await bridge.close();
    await host.acp.stop(host.sessionId);
    rmSync(dir, { recursive: true, force: true });
  });
  host.bindAcpEvents(host.acp);
  host.initResult = await host.acp.start();
  host.sessionId = (await host.acp.createSession(dir)).sessionId;
  bridge.accept(socket);
  socket.emit("data", Buffer.from(JSON.stringify({ op: "hello", version: 3, paneId: PANE_ID }) + "\n"));
  assert.equal(socket.replies[0].canCancelTurn, true);
  assert.equal(socket.replies[0].activeTurnSeq, null);

  const text = "Wait for stop";
  const turn = host.runHostedPrompt(host.sessionId, [{ type: "text", text }], { text });
  const turnSeq = bridge.activeTurnSeq;
  assert.equal(socket.replies.find((row) => row.type === "user").seq, turnSeq);
  const request = (id, seq, instance = bridge.instance) => {
    socket.emit("data", Buffer.from(JSON.stringify({ op: "cancelTurn", id, instance, turnSeq: seq }) + "\n"));
    return socket.replies.find((row) => row.id === id);
  };
  assert.equal(request("wrong-session", turnSeq, "wrong").error, "wrong_session");
  assert.equal(request("stale", turnSeq - 1).error, "turn_not_active");
  assert.equal(request("stop", turnSeq).ok, true);
  assert.equal(request("duplicate", turnSeq).ok, true);
  await turn;
  assert.equal(socket.replies.find((row) => row.type === "done").reason, "cancelled");
  assert.equal(request("idle", turnSeq).error, "turn_not_active");

  const next = "Still connected";
  await host.runHostedPrompt(host.sessionId, [{ type: "text", text: next }], { text: next });
  assert.match(socket.replies.findLast((row) => row.type === "text").text, /Still connected/);
  assert.equal(socket.replies.findLast((row) => row.type === "done").reason, "end_turn");
  assert.equal(socket.destroyed, false);
});

test("a long approval retains its full text live and on reconnect", (t) => {
  const { bridge } = harness(t);
  const connect = () => {
    const socket = fakeSocket();
    bridge.accept(socket);
    socket.emit("data", Buffer.from(JSON.stringify({op:"hello",version:3,paneId:PANE_ID})+"\n"));
    return socket;
  };
  const first = connect();
  const request = permissionRequest();
  const description = "界😀".repeat(66_000);
  request.params.description = description;
  bridge.permission(request,"perm-large");
  const [header, approval] = first.replies.slice(-2);
  assert.equal(header.type,"largeRecord");
  assert.equal(header.bytes,Buffer.byteLength(JSON.stringify(approval)));
  assert.equal(approval.description,description);
  const replay = connect().replies;
  assert.equal(replay[1].type,"largeRecord");
  assert.equal(replay[2].type,"pendingPermission");
  assert.equal(replay[2].description,description);
  assert.equal(replay.at(-1).type,"synced");
});

test("an approval over the transport ceiling leaves chat and reconnect available", (t) => {
  const { bridge } = harness(t);
  const socket = fakeSocket();
  bridge.accept(socket);
  const hello = Buffer.from(JSON.stringify({op:"hello",version:3,paneId:PANE_ID})+"\n");
  socket.emit("data", hello);
  const request = permissionRequest();
  request.params.description = "a".repeat(8 * 1024 * 1024);
  bridge.permission(request,"perm-large");
  assert.equal(socket.destroyed,false);
  assert.equal(socket.replies.at(-1).permissionId,"perm-large");
  assert.deepEqual(socket.replies.at(-1).options,[]);
  const next = fakeSocket();
  bridge.accept(next);
  next.emit("data", hello);
  assert.equal(next.replies.at(-1).type,"synced");
});
