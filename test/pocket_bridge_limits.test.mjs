import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PocketBridge } from "../src/acp/pocket_bridge.mjs";

const PANE_ID = "w1:p2";
const PROMPT_CHARS = 12_000;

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

function harness(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-bridge-limits-"));
  const prompted = [];
  const host = {
    busy: false,
    sessionId: "session-1",
    shuttingDown: false,
    openingSession: false,
    scheduleIdleCheck() {},
    runHostedPrompt(sessionId, blocks, meta) { prompted.push({ sessionId, blocks, meta }); },
  };
  const bridge = new PocketBridge(host, path.join(dir, "pocket.sock"));
  bridge.sessionMetadata = { version: 1, paneId: PANE_ID, label: "Mock ACP" };
  const socket = fakeSocket();
  t.after(async () => { await bridge.close(); rmSync(dir, { recursive: true, force: true }); });
  bridge.accept(socket);
  socket.emit("data", Buffer.from(JSON.stringify({ op: "hello", version: 3, paneId: PANE_ID }) + "\n"));
  const hello = socket.replies.find((reply) => reply.type === "hello");
  assert.ok(hello, "bridge authenticates the test peer");
  socket.replies.length = 0;
  const send = (msg) => socket.emit("data", Buffer.from(JSON.stringify(msg) + "\n"));
  return { bridge, socket, send, prompted, instance: hello.instance };
}

test("a 12k-character CJK prompt is parsed, acknowledged and dispatched", {
  skip: process.platform === "win32",
}, (t) => {
  const { socket, send, prompted, instance } = harness(t);
  const text = "漢".repeat(PROMPT_CHARS);
  const lineBytes = Buffer.byteLength(JSON.stringify({ op: "prompt", id: "cjk", instance, text }) + "\n");
  assert.ok(lineBytes > 20_000, "the regression case exceeds the old byte cap");

  send({ op: "prompt", id: "cjk", instance, text });

  assert.equal(socket.destroyed, false);
  assert.deepEqual(socket.replies, [{ type: "ack", id: "cjk", ok: true }]);
  assert.equal(prompted.length, 1);
  assert.equal(prompted[0].sessionId, "session-1");
  assert.equal(prompted[0].blocks[0].text, text);
  assert.deepEqual(prompted[0].meta, { text, pocketRequestId: "cjk" });
});

test("a prompt above the character limit is rejected with an ack, not dropped", {
  skip: process.platform === "win32",
}, (t) => {
  const { socket, send, prompted, instance } = harness(t);

  send({ op: "prompt", id: "long", instance, text: "a".repeat(PROMPT_CHARS + 1) });

  assert.equal(socket.destroyed, false);
  assert.deepEqual(socket.replies, [{ type: "ack", id: "long", ok: false, error: "invalid_prompt" }]);
  assert.deepEqual(prompted, []);
});
