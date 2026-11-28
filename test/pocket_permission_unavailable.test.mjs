import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MAX_PENDING_PERMISSIONS, PocketBridge } from "../src/acp/pocket_bridge.mjs";

function harness(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "lucid-pocket-permission-"));
  const bridge = new PocketBridge({ busy: true, sessionId: "s" }, path.join(dir, "pocket.sock"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = () => bridge.log.map((entry) => JSON.parse(entry.line));
  const request = (options, title = "Read file") => ({
    params: { sessionId: "s", options,
      toolCall: { title, kind: "read", locations: [{ path: "/work/app.mjs" }] } },
  });
  return { bridge, events, request };
}

const allowOnce = (id) => ({ optionId: id, name: "Allow once", kind: "allow_once" });

test("an approval without a one-time option is reported as needing the terminal", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request([{ optionId: "always", name: "Always allow", kind: "allow_always" }]), "p1");

  assert.deepEqual(events(), [{
    type: "progress",
    toolId: "pocket-permission",
    title: "Approval needs the Lucid terminal",
    status: "No one-time approval option was offered",
    seq: 1,
  }]);
});

test("duplicate option ids are reported as needing the terminal", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request([allowOnce("same"), allowOnce("same")]), "p1");

  const [notice] = events();
  assert.equal(notice.type, "progress");
  assert.equal(notice.toolId, "pocket-permission");
  assert.equal(notice.title, "Approval needs the Lucid terminal");
  assert.equal(notice.status, "Duplicate approval options");
  assert.equal(notice.seq, 1);
});

test("the pending approval cap reports too many approvals instead of dropping", (t) => {
  const { bridge, events, request } = harness(t);
  for (let i = 0; i < MAX_PENDING_PERMISSIONS; i++) {
    bridge.permission(request([allowOnce(`option-${i}`)]), `p${i}`);
  }

  bridge.permission(request([allowOnce("option-overflow")], "Overflowing tool"), "p-overflow");

  const all = events();
  assert.equal(all.filter((event) => event.type === "permission").length, MAX_PENDING_PERMISSIONS);
  const [notice] = all.filter((event) => event.type === "progress");
  assert.equal(notice.toolId, "pocket-permission");
  assert.equal(notice.title, "Approval needs the Lucid terminal");
  assert.match(notice.status, /too many approvals are pending/i);
  assert.equal(bridge.pending.size, MAX_PENDING_PERMISSIONS);
});

test("a sensitive agent tool title never reaches a progress notice or the log", (t) => {
  const { bridge } = harness(t);
  const title = "Bash: curl -H 'Authorization: Bearer sekret'";

  bridge.permission({
    params: { sessionId: "s",
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
      toolCall: { title, kind: "execute", rawInput: { command: "curl -H 'Authorization: Bearer sekret'" } } },
  }, "p1");

  const all = bridge.log.map((entry) => JSON.parse(entry.line));
  const progress = all.filter((event) => event.type === "progress");
  assert.equal(progress.length, 1);
  assert.equal(progress[0].title, "Approval needs the Lucid terminal");
  assert.equal(progress[0].status, "execute actions need terminal review");
  assert.doesNotMatch(JSON.stringify(progress), /Bash|Authorization|sekret/);
  assert.doesNotMatch(bridge.log.map((entry) => entry.line).join(""), /Bash|Authorization|sekret/);
});
