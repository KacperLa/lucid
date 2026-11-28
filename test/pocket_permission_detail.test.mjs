import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PocketBridge } from "../src/acp/pocket_bridge.mjs";

function harness(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-pocket-detail-"));
  const bridge = new PocketBridge({ busy: true, sessionId: "s" }, path.join(dir, "pocket.sock"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = () => bridge.log.map((entry) => JSON.parse(entry.line));
  const request = (toolCall) => ({
    params: {
      sessionId: "s",
      toolCall: { title: "Run command", ...toolCall },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
    },
  });
  return { bridge, events, request };
}

const permissionEvents = (events) => events.filter((event) => event.type === "permission");
const notices = (events) => events.filter((event) => event.type === "progress");

test("a read approval previews its file paths", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({
    kind: "read",
    locations: [{ path: "/work/project/src/app.mjs" }],
    rawInput: { file_path: "/work/project/package.json" },
  }), "p1");

  const [event] = permissionEvents(events());
  assert.equal(event.type, "permission");
  assert.match(event.detail, /^kind: read$/m);
  assert.match(event.detail, /^paths: \/work\/project\/src\/app\.mjs, \/work\/project\/package\.json$/m);
});

test("a read approval never forwards free-form rawInput values", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({
    kind: "read",
    locations: [{ path: "/work/notes.md" }],
    rawInput: {
      command: "curl -H 'Authorization: Bearer sk-live-123'",
      token: "hunter2",
      content: "BEGIN PRIVATE KEY",
      query: "select * from users",
      url: "https://example.test/?secret=1",
      diff: "+ apiKey = 'sk-live-123'",
    },
  }), "p1");

  const [event] = permissionEvents(events());
  const wire = JSON.stringify(events());
  assert.equal(event.type, "permission");
  assert.doesNotMatch(wire, /sk-live-123|hunter2|PRIVATE KEY|select \* from users|secret=1|apiKey/);
  assert.doesNotMatch(event.detail, /^(input|command|token):/m);
  assert.match(event.detail, /^paths: \/work\/notes\.md$/m);
});

test("an execute approval is refused and its secret command never reaches the log", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({
    kind: "execute",
    locations: [{ path: "/work/project" }],
    rawInput: { command: "deploy --token sk-live-123" },
  }), "p1");

  const all = events();
  assert.deepEqual(permissionEvents(all), []);
  const [notice] = notices(all);
  assert.equal(notice.title, "Approval needs the Lucid terminal");
  assert.equal(notice.status, "Run command · execute actions need terminal review");
  assert.equal(bridge.pending.size, 0);
  assert.doesNotMatch(bridge.log.map((entry) => entry.line).join(""), /deploy|sk-live-123/);
});

test("an edit approval is not previewable", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({ kind: "edit", locations: [{ path: "/work/app.mjs" }] }), "p1");

  assert.deepEqual(permissionEvents(events()), []);
  assert.match(notices(events())[0].status, /edit actions need terminal review/);
});

test("a read without paths is refused with a reason", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({ kind: "read", rawInput: { command: "cat .env" } }), "p1");

  assert.deepEqual(permissionEvents(events()), []);
  assert.match(notices(events())[0].status, /No file path was provided/);
  assert.equal(bridge.pending.size, 0);
});

test("a read with too many paths is refused instead of truncated", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({
    kind: "read",
    locations: [1, 2, 3, 4, 5].map((i) => ({ path: `/work/file-${i}.mjs` })),
  }), "p1");

  assert.deepEqual(permissionEvents(events()), []);
  assert.match(notices(events())[0].status, /Too many files to summarise/);
});

test("a read with an over-length path is refused instead of truncated", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({
    kind: "read",
    locations: [{ path: `/work/${"a".repeat(200)}.mjs` }],
  }), "p1");

  assert.deepEqual(permissionEvents(events()), []);
  assert.match(notices(events())[0].status, /too long to summarise/);
});

test("a think approval previews only its kind", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({
    kind: "think",
    rawInput: { content: "reasoning that must stay local" },
  }), "p1");

  const [event] = permissionEvents(events());
  assert.equal(event.detail, "kind: think");
});

test("only previewable approvals enter pending", (t) => {
  const { bridge, request } = harness(t);

  bridge.permission(request({ kind: "read", locations: [{ path: "/work/a.mjs" }] }), "read");
  bridge.permission(request({ kind: "edit", locations: [{ path: "/work/a.mjs" }] }), "edit");
  bridge.permission(request({ kind: "execute", rawInput: { command: "rm -rf /" } }), "execute");
  bridge.permission(request({ kind: "fetch", rawInput: { url: "https://example.test" } }), "fetch");
  bridge.permission(request({ kind: "unknown", rawInput: {} }), "unknown");

  assert.deepEqual([...bridge.pending.keys()], ["read"]);
});
