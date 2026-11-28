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

test("permission detail shows the command and path and redacts secrets", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({
    kind: "execute",
    locations: [{ path: "/work/project/src/app.mjs" }],
    rawInput: { command: "node --test", apiKey: "sk-live-123", nested: { password: "hunter2" } },
  }), "p1");

  const [event] = events();
  assert.equal(event.type, "permission");
  assert.equal(typeof event.detail, "string");
  assert.match(event.detail, /^kind: execute$/m);
  assert.match(event.detail, /^paths: \/work\/project\/src\/app\.mjs$/m);
  assert.match(event.detail, /^input: /m);
  assert.match(event.detail, /"command":"node --test"/);
  assert.match(event.detail, /"apiKey":"\[redacted\]"/);
  assert.match(event.detail, /"password":"\[redacted\]"/);
  assert.doesNotMatch(event.detail, /sk-live-123|hunter2/);
});

test("permission detail is empty when there is nothing safe to show", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({}), "p1");

  assert.equal(events()[0].detail, "");
});

test("permission detail stays bounded for huge and cyclic input", (t) => {
  const { bridge, events, request } = harness(t);
  const cyclic = { command: "x".repeat(5000) };
  cyclic.self = cyclic;
  cyclic.items = Array.from({ length: 50 }, (_, i) => ({ i, text: "y".repeat(1000) }));
  const huge = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`key${i}`, "z".repeat(2000)]));

  assert.doesNotThrow(() => bridge.permission(request({ kind: "execute", rawInput: cyclic }), "p1"));
  assert.doesNotThrow(() => bridge.permission(request({ kind: "execute", rawInput: huge }), "p2"));

  const details = events().map((event) => event.detail);
  assert.equal(details.length, 2);
  for (const detail of details) {
    assert.equal(typeof detail, "string");
    assert.ok(detail.length <= 1000, `detail was ${detail.length} chars`);
  }
  assert.match(details[0], /\[cycle\]/);
});
