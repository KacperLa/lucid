import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { POCKET_CANCEL_GRACE_MS, SessionHost } from "../src/acp/host.mjs";
import { PocketBridge } from "../src/acp/pocket_bridge.mjs";

const PANE_ID = "w1:p2";
const AGENT = fileURLToPath(new URL("./fixtures/pocket_agent.mjs", import.meta.url));
const ORCHESTRATOR = fileURLToPath(new URL("./fixtures/pocket_orchestrator.mjs", import.meta.url));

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

function dones(socket) {
  return socket.replies.filter((row) => row.type === "done");
}

function sendOp(socket, payload) {
  socket.emit("data", Buffer.from(`${JSON.stringify(payload)}\n`));
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for a pocket event");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

async function boot(t, { args = [], orchestrator = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-pocket-cancel-"));
  let command = process.execPath;
  let launchArgs = [AGENT, ...args];
  if (orchestrator) {
    command = path.join(dir, "orch.sh");
    writeFileSync(command, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(ORCHESTRATOR)} "$@"\n`);
    chmodSync(command, 0o755);
    launchArgs = [];
  }
  const host = new SessionHost({
    hostId: "cancel-test",
    bgDir: dir,
    cwd: dir,
    socketPath: path.join(dir, "host.sock"),
    launchSpec: { name: "Mock ACP", command, args: launchArgs },
    bypassPermissions: orchestrator,
  });
  if (orchestrator) {
    host.baseLaunchSpec = { command, args: [] };
    host.orchestratorConfig = { modelLabel: "Orchestrator" };
    host.sessionId = "orch-session";
  }
  const bridge = new PocketBridge(host, path.join(dir, "pocket.sock"));
  host.pocket = bridge;
  bridge.sessionMetadata = { version: 1, paneId: PANE_ID, label: "Mock ACP" };
  const socket = fakeSocket();
  t.after(async () => {
    clearTimeout(host.idleTimer);
    clearTimeout(host.metaDirtyTimer);
    clearTimeout(host.pocketTurn?.graceTimer);
    host.shuttingDown = true;
    await bridge.close();
    await host.orchestratorStream?.stop().catch(() => {});
    await host.acp?.stop?.(host.sessionId).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  if (!orchestrator) {
    host.bindAcpEvents(host.acp);
    host.initResult = await host.acp.start();
    host.sessionId = (await host.acp.createSession(dir)).sessionId;
  }
  bridge.accept(socket);
  sendOp(socket, { op: "hello", version: 3, paneId: PANE_ID });
  return { host, bridge, socket };
}

function cancel(socket, bridge, id = "stop", turnSeq = bridge.activeTurnSeq, instance = bridge.instance) {
  sendOp(socket, { op: "cancelTurn", id, instance, turnSeq });
  return socket.replies.find((row) => row.id === id);
}

test("an agent error without a cancel still finishes as agent_error", async (t) => {
  const { host, socket } = await boot(t);
  const text = "Fail this turn";
  await host.runHostedPrompt(host.sessionId, [{ type: "text", text }], { text });
  assert.equal(dones(socket).at(-1).reason, "agent_error");
  assert.ok(host.eventLog.some((event) => event.level === "error" && /boom/.test(event.text)));

  const next = "Still connected";
  await host.runHostedPrompt(host.sessionId, [{ type: "text", text: next }], { text: next });
  assert.match(socket.replies.findLast((row) => row.type === "text").text, /turn 2: Still connected/);
  assert.equal(dones(socket).at(-1).reason, "end_turn");
});

test("an agent that throws on cancel reports cancelled and keeps the same process", async (t) => {
  const { host, bridge, socket } = await boot(t, { args: ["throw"] });
  const text = "Wait for stop";
  const pid = host.acp.child.pid;
  const started = Date.now();
  const turn = host.runHostedPrompt(host.sessionId, [{ type: "text", text }], { text });
  assert.equal(cancel(socket, bridge, "wrong", bridge.activeTurnSeq, "wrong").error, "wrong_session");
  assert.equal(cancel(socket, bridge, "stale", bridge.activeTurnSeq - 1).error, "turn_not_active");
  assert.equal(cancel(socket, bridge).ok, true);
  assert.equal(cancel(socket, bridge, "duplicate").ok, true);
  await turn;
  assert.ok(Date.now() - started < POCKET_CANCEL_GRACE_MS);
  assert.deepEqual(dones(socket).map((row) => row.reason), ["cancelled"]);
  assert.equal(host.acp.child.pid, pid);
  assert.ok(host.eventLog.some((event) => event.type === "notice" && event.text === "Turn cancelled."));
  assert.equal(host.eventLog.some((event) => event.level === "error"), false);
  assert.equal(cancel(socket, bridge, "idle").error, "turn_not_active");

  const next = "Still connected";
  await host.runHostedPrompt(host.sessionId, [{ type: "text", text: next }], { text: next });
  assert.match(socket.replies.findLast((row) => row.type === "text").text, /turn 2: Still connected/);
  assert.equal(dones(socket).at(-1).reason, "end_turn");
});

test("an agent that ignores cancel ends once as cancelled, then the next turn works", { timeout: 20000 }, async (t) => {
  const { host, bridge, socket } = await boot(t, { args: ["ignore"] });
  const text = "Wait for stop";
  const pid = host.acp.child.pid;
  const turnSeq = () => bridge.activeTurnSeq;
  const started = Date.now();
  const turn = host.runHostedPrompt(host.sessionId, [{ type: "text", text }], { text });
  const running = turnSeq();
  assert.equal(cancel(socket, bridge, "stop", running).ok, true);
  await turn;
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= POCKET_CANCEL_GRACE_MS - 50, `ended early (${elapsed}ms)`);
  assert.ok(elapsed < 8000, `waited for the agent (${elapsed}ms) instead of the grace period`);
  assert.deepEqual(dones(socket).map((row) => row.reason), ["cancelled"]);
  assert.equal(typeof host.acp.child?.pid, "number");
  assert.notEqual(host.acp.child.pid, pid);
  assert.equal(cancel(socket, bridge, "idle", running).error, "turn_not_active");

  const next = "Still connected";
  await host.runHostedPrompt(host.sessionId, [{ type: "text", text: next }], { text: next });
  assert.match(socket.replies.findLast((row) => row.type === "text").text, /turn 1: Still connected/);
  assert.deepEqual(dones(socket).map((row) => row.reason), ["cancelled", "end_turn"]);
});

test("a prompt result arriving after the grace period does not emit a second done", { timeout: 15000 }, async (t) => {
  const { host, bridge, socket } = await boot(t);
  const prompts = [];
  host.acp.sendPrompt = () => new Promise((resolve) => { prompts.push(resolve); });
  host.acp.cancelTurn = () => {};
  host.recoverHungCancel = async () => {
    prompts[0]({ stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
  const text = "Wait for stop";
  const started = Date.now();
  const turn = host.runHostedPrompt(host.sessionId, [{ type: "text", text }], { text });
  assert.equal(prompts.length, 1);
  assert.equal(cancel(socket, bridge).ok, true);
  await turn;
  assert.ok(Date.now() - started >= POCKET_CANCEL_GRACE_MS - 50);
  assert.deepEqual(dones(socket).map((row) => row.reason), ["cancelled"]);

  const next = "Next turn";
  const follow = host.runHostedPrompt(host.sessionId, [{ type: "text", text: next }], { text: next });
  await waitFor(() => prompts.length === 2);
  prompts[1]({ stopReason: "end_turn" });
  await follow;
  assert.deepEqual(dones(socket).map((row) => row.reason), ["cancelled", "end_turn"]);
});

test("orchestrator mode reports cancelled when a stopped turn returns success or an error", { timeout: 15000 }, async (t) => {
  const { host, bridge, socket } = await boot(t, { orchestrator: true });
  const texts = () => socket.replies.filter((row) => row.type === "text").map((row) => row.text);

  const first = "Wait for stop";
  const started = Date.now();
  const turn = host.runHostedPrompt(host.sessionId, [{ type: "text", text: first }], { text: first });
  await waitFor(() => texts().includes("working"));
  assert.equal(cancel(socket, bridge).ok, true);
  await turn;
  assert.ok(Date.now() - started < POCKET_CANCEL_GRACE_MS);
  assert.deepEqual(dones(socket).map((row) => row.reason), ["cancelled"]);

  const failing = "Wait for stop as error";
  const again = host.runHostedPrompt(host.sessionId, [{ type: "text", text: failing }], { text: failing });
  await waitFor(() => texts().filter((row) => row === "working").length === 2);
  assert.equal(cancel(socket, bridge, "stop-error").ok, true);
  await again;
  assert.deepEqual(dones(socket).map((row) => row.reason), ["cancelled", "cancelled"]);
  assert.equal(host.eventLog.some((event) => event.level === "error"), false);

  const next = "Still connected";
  await host.runHostedPrompt(host.sessionId, [{ type: "text", text: next }], { text: next });
  assert.match(socket.replies.findLast((row) => row.type === "text").text, /Still connected/);
  assert.equal(dones(socket).at(-1).reason, "end_turn");
});
