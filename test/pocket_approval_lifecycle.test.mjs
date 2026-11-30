import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SessionHost } from "../src/acp/host.mjs";
import { HostAcpClient } from "../src/acp/host_client.mjs";
import { LucidApp } from "../src/app.mjs";
import { PocketBridge } from "../src/acp/pocket_bridge.mjs";
import { OrchestratorStreamClient } from "../src/acp/stream_client.mjs";
import { permissionView } from "../src/acp/permissions.mjs";

function harness(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pocket-approvals-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const host = new SessionHost({ hostId: "permission-test", cwd: dir, launchSpec: { name: "Mock ACP" } });
  const bridge = new PocketBridge(host, path.join(dir, "pocket.sock"));
  const terminal = [];
  host.pocket = bridge;
  host.sessionId = "session";
  host.flushMetaNow = () => {};
  host.scheduleIdleCheck = () => {};
  host.scheduleMetaFlush = () => {};
  host.sendToClient = (message) => terminal.push(message);
  return { host, bridge, terminal };
}

test("approval titles fall back through sanitized candidates only", () => {
  const escape = String.fromCharCode(27);
  const unsafe = escape + "[0m";
  assert.equal(permissionView({ title: unsafe, toolCall: {title: unsafe + "Agent title"} }).title, "Agent title");
  assert.equal(permissionView({ title: unsafe, toolCall: {title: unsafe} }).title, "Permission required");
});

test("host snapshots one approval view for terminal live and reattached, and for Pocket", async (t) => {
  const { host, bridge, terminal } = harness(t);
  host.busy = true;
  const toolId = "approval-tool";
  const update = (command) => host.handleBackendSessionUpdate({ sessionId: host.sessionId,
    update: { sessionUpdate: "tool_call_update", toolCallId: toolId, rawInput: { command } } });
  const params = { sessionId: host.sessionId, toolCall: { toolCallId: toolId, rawInput: {} } };
  update("initial");
  host.handleBackendPermissionRequest({ params, cancel() {} });
  update("later update");
  const request = terminal.find((msg) => msg.type === "permissionRequest");
  const { type, permissionId, ...pocket } = bridge.pending.get(request.permId).view;
  assert.deepEqual(request.view, pocket);
  assert.equal(request.view.detail, "$ initial");

  const replies = [];
  await host.handleClientMessage({write: (line) => replies.push(JSON.parse(line))}, '{"op":"attach","id":"r_1"}');
  const reattached = replies[0].result.pendingPermissions[0];
  assert.deepEqual(reattached.view, pocket);
  const client = new HostAcpClient({hostId: host.hostId, socketPath: host.socketPath});
  const handle = client.makePermissionHandle(reattached.permId, reattached.params, reattached.view);
  const app = {permissionQueue:[handle], scheduleRender() {},
    toolMap:new Map([[toolId, {rawInputSummary:"$ later update"}]])};
  LucidApp.prototype.openNextPermissionModal.call(app);
  assert.equal(app.modal.detailPreview, pocket.detail);
  assert.equal(app.modal.params.title, pocket.title);
  assert.equal(permissionView({ toolCall: {rawInput: { command: "explicit" }} }, "$ stale").detail, "$ explicit");
});

test("stopping an Orchestrator turn dismisses approvals and rejects late requests", (t) => {
  const { host, bridge, terminal } = harness(t);
  const stream = new OrchestratorStreamClient();
  stream.configure({sessionId: host.sessionId});
  stream.activeTurn = {cancelled: false};
  stream.on("permissionRequest", (request) => host.handleBackendPermissionRequest(request));
  host.busy = true;
  host.pocketTurn = { controller: new AbortController(), cancelBackend: () => stream.cancelTurn() };
  let cancelled = 0;
  const request = () => ({
    params: { title:"Review" },
    cancel() { ++cancelled; },
  });
  stream.permissionBridge.emit("permissionRequest", request());
  assert.equal(terminal.at(-1).params.sessionId, host.sessionId);
  assert.equal(bridge.pending.size, 1);
  assert.equal(host.cancelPocketTurn(), true);
  assert.equal(bridge.pending.size, 0);
  assert.equal(host.pendingPermissions.size, 0);
  assert.equal(terminal.at(-1).type, "permissionResolved");
  stream.permissionBridge.emit("permissionRequest", request());
  stream.activeTurn = null;
  stream.permissionBridge.emit("permissionRequest", request());
  assert.equal(cancelled, 3);
  assert.equal(bridge.pending.size, 0);
});

test("Orchestrator permission socket closure dismisses the request on both surfaces", (t) => {
  const { host, bridge, terminal } = harness(t);
  const stream = new OrchestratorStreamClient();
  stream.configure({sessionId: host.sessionId});
  stream.activeTurn = {cancelled: false};
  stream.on("permissionRequest", (request) => host.handleBackendPermissionRequest(request));
  const socket = new EventEmitter();
  socket.setEncoding = () => {};
  socket.end = () => assert.fail("the remote socket is already closed");
  stream.permissionBridge.handleConnection(socket);
  socket.emit("data", JSON.stringify({toolName:"run_command", args:{command:"pwd"}}) + "\n");
  assert.equal(bridge.pending.size, 1);
  socket.emit("close");
  assert.equal(bridge.pending.size, 0);
  assert.equal(host.pendingPermissions.size, 0);
  assert.equal(terminal.at(-1).type, "permissionResolved");
});

test("finishing a shared turn dismisses unresolved permission requests", async (t) => {
  const { host, bridge, terminal } = harness(t);
  let cancelled = 0;
  host.acp = { async sendPrompt() {
    host.handleBackendPermissionRequest({ params: { sessionId:host.sessionId }, cancel() { ++cancelled; } });
    assert.equal(bridge.pending.size, 1);
    return { stopReason:"end_turn" };
  }};
  await host.runHostedPrompt(host.sessionId, [{type:"text", text:"Prompt"}], {text:"Prompt"});
  assert.equal(cancelled, 1);
  assert.equal(bridge.pending.size, 0);
  assert.equal(host.pendingPermissions.size, 0);
  assert.deepEqual(terminal.slice(-2).map((msg) => msg.type), ["permissionResolved", "promptDone"]);
});
