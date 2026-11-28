import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HOST_POCKET_BUSY, HOST_SESSION_UNAVAILABLE } from "../src/acp/protocol.mjs";
import { HostAcpClient } from "../src/acp/host_client.mjs";
import { SessionHost } from "../src/acp/host.mjs";

function makeHost(dir) {
  const launchSpec = { name: "Mock ACP", command: process.execPath, args: ["-e", ""] };
  const host = new SessionHost({
    hostId: "pocket-errors",
    socketPath: path.join(dir, "h.sock"),
    bgDir: dir,
    cwd: dir,
    launchSpec,
    // Only the presence of a Pocket binding matters to the sendPrompt guard.
    pocket: { paneId: "w1:p2", herdrSession: "work" },
  });
  host.pocket = {};
  return host;
}

function fakeSocket() {
  const replies = [];
  return {
    destroyed: false,
    replies,
    write(msg) {
      replies.push(JSON.parse(msg));
      return true;
    },
    end() {},
    destroy() {
      this.destroyed = true;
    },
    on() {},
  };
}

async function sendPrompt(host, sessionId) {
  const socket = fakeSocket();
  await host.handleClientMessage(
    socket,
    JSON.stringify({ id: 1, op: "sendPrompt", sessionId, blocks: [{ type: "text", text: "hi" }] }),
  );
  assert.equal(socket.replies.length, 1);
  return socket.replies[0];
}

test("a busy shared session rejects with the busy code and its authoritative count", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-host-errors-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const host = makeHost(dir);
  host.sessionId = "s1";
  host.busy = true;
  host.activePromptCount = 2;

  const reply = await sendPrompt(host, "s1");
  assert.equal(reply.errorCode, HOST_POCKET_BUSY);
  assert.equal(typeof reply.errorData?.activePromptCount, "number");
  assert.equal(reply.errorData.activePromptCount, 2);
});

test("a missing or mismatched shared session rejects with the unavailable code", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-host-errors-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const missing = makeHost(dir);
  missing.sessionId = "";
  const missingReply = await sendPrompt(missing, "s1");
  assert.equal(missingReply.errorCode, HOST_SESSION_UNAVAILABLE);
  assert.notEqual(missingReply.errorCode, HOST_POCKET_BUSY);
  assert.equal(missingReply.errorData, undefined);

  const mismatched = makeHost(dir);
  mismatched.sessionId = "s1";
  mismatched.activePromptCount = 3;
  const mismatchReply = await sendPrompt(mismatched, "s2");
  assert.equal(mismatchReply.errorCode, HOST_SESSION_UNAVAILABLE);
  assert.notEqual(mismatchReply.errorCode, HOST_POCKET_BUSY);
  assert.equal(mismatchReply.errorData, undefined);
});

function rejectingClient(errorData) {
  const client = new HostAcpClient({ hostId: "h", socketPath: "/nonexistent" });
  let rejected;
  client.pending.set("r1", {
    timer: null,
    resolve: () => assert.fail("expected rejection"),
    reject: (err) => {
      rejected = err;
    },
  });
  client.handleMessage(
    JSON.stringify({ type: "response", id: "r1", error: "nope", errorCode: HOST_POCKET_BUSY, errorData }),
  );
  return rejected;
}

test("HostAcpClient exposes plain-object errorData as err.data", () => {
  const err = rejectingClient({ activePromptCount: 4 });
  assert.equal(err.code, HOST_POCKET_BUSY);
  assert.deepEqual(err.data, { activePromptCount: 4 });
  assert.equal(rejectingClient([1, 2]).data, undefined);
});

test("a deferred Pocket bind failure reaches the createSession reply", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-host-bind-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const host = new SessionHost({
    hostId: "pocket-bind",
    socketPath: path.join(dir, "h.sock"),
    bgDir: dir,
    cwd: dir,
    launchSpec: { name: "Mock ACP", command: process.execPath, args: ["-e", ""] },
    pocket: { paneId: "w1:p2", herdrSession: "default", root: path.join(dir, ".lucid-pocket") },
  });
  host.initResult = { protocolVersion: 1 };
  host.preparePocket();
  assert.equal(host.pocketError, "");
  // A regular file at the socket path makes the deferred listen fail without
  // letting a real bridge bind.
  writeFileSync(host.pocket.socketPath, "not a socket");
  host.acp.createSession = async () => ({ sessionId: "s1" });

  const socket = fakeSocket();
  await host.handleClientMessage(socket, JSON.stringify({ id: 1, op: "createSession", cwd: dir }));
  assert.equal(socket.replies.length, 1);
  assert.equal(socket.replies[0].result.sessionId, "s1");
  assert.match(socket.replies[0].result.pocketError, /Unsafe Pocket socket/);
  assert.match(host.pocketError, /Unsafe Pocket socket/);
});

test("HostAcpClient copies a createSession pocketError onto the client", async () => {
  const client = new HostAcpClient({ hostId: "h", socketPath: "/nonexistent" });
  client.request = async (op) => {
    assert.equal(op, "createSession");
    return { sessionId: "s1", pocketError: "Pocket bind failed" };
  };
  const result = await client.createSession("/tmp");
  assert.equal(result.sessionId, "s1");
  assert.equal(client.pocketError, "Pocket bind failed");
});
