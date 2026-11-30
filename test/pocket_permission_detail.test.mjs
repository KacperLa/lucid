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

test("an execute approval with extra execution inputs stays in the terminal", (t) => {
  const { bridge, events, request } = harness(t);

  bridge.permission(request({
    kind: "execute",
    locations: [{ path: "/work/project" }],
    rawInput: { command: "deploy --token sk-live-123", env: { PROFILE: "alternate" } },
  }), "p1");

  const all = events();
  assert.deepEqual(permissionEvents(all), []);
  const [notice] = notices(all);
  assert.equal(notice.title, "Approval needs the Lucid terminal");
  assert.equal(notice.status, "execute actions need terminal review");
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

test("Bash approval uses the complete permission input but redacts replay", (t) => {
  const {bridge,events,request}=harness(t);
  bridge.host.pocketSessionCwd="/actual/session directory";
  const live=[];
  bridge.socket={destroyed:false,writableLength:0,write:line=>live.push(JSON.parse(line))};
  const command="  printf 'one'\nprintf 'two'  ";
  bridge.permission(request({kind:"other",title:"bash",rawInput:{command,description:"User-facing description"}}),"shell-1");
  assert.deepEqual(live[0].shell,{command,cwd:"/actual/session directory"});
  assert.deepEqual(bridge.pending.get("shell-1").view.shell,live[0].shell);
  assert.equal(events()[0].title,"Bash command");
  assert.equal(events()[0].shell,undefined);
  assert.equal(events()[0].seq,live[0].seq);
  assert.doesNotMatch(JSON.stringify(events()),/printf|session directory|User-facing/);
  bridge.mirrorPermissionResolved("shell-1","allow",false);
  assert.equal(bridge.pending.has("shell-1"),false);
  assert.equal(events().at(-1).type,"permissionResolved");
});

test("unreviewable or ambiguous Bash does not become approvable", (t) => {
  const {bridge,events,request}=harness(t);
  bridge.host.pocketSessionCwd="/work";
  for (const rawInput of [{}, {command:"pwd",env:{PATH:"/other"}}, {command:"pwd",workdir:"relative"},
    {command:"pwd",cwd:"/a",workdir:"/b"}, {command:"pwd",cmd:"whoami"},
    {command:"x".repeat(8001)}, {command:"printf '\u202e'"}]) {
    bridge.permission(request({kind:"other",title:"bash",rawInput}),"shell-1");
  }
  assert.equal(bridge.pending.size,0);
  assert.equal(permissionEvents(events()).length,0);
});

test("Execute approvals can use the command as the title and exact cwd", (t) => {
  const {bridge,request}=harness(t);
  bridge.host.pocketSessionCwd="/work";
  bridge.permission(request({kind:"execute",title:"pwd",rawInput:{command:"pwd",cwd:"/project"}}),"shell-1");
  assert.deepEqual(bridge.pending.get("shell-1").view.shell,{command:"pwd",cwd:"/project"});
});

test("Bash uses the existing one-time decision route, never permanent approval", (t) => {
  const {bridge,request}=harness(t);
  bridge.host.pocketSessionCwd="/work";
  const decisions=[];
  bridge.host.resolveHostedPermission=(...args)=>{
    decisions.push(args);
    bridge.mirrorPermissionResolved(...args);
    return true;
  };
  const req=request({kind:"execute",name:"shell",title:"Shell command",rawInput:{command:"pwd"},locations:[{path:"/workspace"}]});
  req.params.options.push({optionId:"always",name:"Always allow",kind:"allow_always"});
  bridge.permission(req,"shell-1");
  const replies=[];
  const socket={destroyed:false,writableLength:0,write:line=>replies.push(JSON.parse(line))};
  const message={op:"permission",id:"decision",instance:bridge.instance,permissionId:"shell-1"};
  bridge.receive(socket,{...message,optionId:"always"});
  bridge.receive(socket,{...message,optionId:"allow"});
  bridge.receive(socket,{...message,optionId:"allow"});
  assert.deepEqual(replies.map(row=>row.error ?? row.ok),["invalid_option",true,"permission_closed"]);
  assert.deepEqual(decisions,[["shell-1","allow",false]]);
});

test("the command choices are shared with Lucid without identifying the backend", (t) => {
  const {bridge,request}=harness(t);
  bridge.host.acp={agentInfo:{name:"Unrecognized ACP agent"}};
  bridge.permission(request({kind:"execute",name:"exec_command",rawInput:{CommandLine:"printf ok",Cwd:"/project"}}),"command-line");
  bridge.permission(request({title:"bash",rawInput:{cmd:"pwd",workDir:"/other"}}),"bash");
  assert.deepEqual(bridge.pending.get("command-line").view.shell,{command:"printf ok",cwd:"/project"});
  assert.deepEqual(bridge.pending.get("bash").view.shell,{command:"pwd",cwd:"/other"});
});

test("Pocket can review a permission that omits input when the same active tool already provided it", (t) => {
  const {bridge,request}=harness(t);
  bridge.host.pocketSessionCwd="/work";
  bridge.mirrorPrompt("hello","r1");
  bridge.mirrorUpdate({sessionId:"s",update:{sessionUpdate:"tool_call",toolCallId:"tc",
    kind:"execute",title:"bash",rawInput:{command:"printf ok",cwd:"/work"}}});
  bridge.permission(request({toolCallId:"other",kind:"other",title:"bash",rawInput:{}}),"not-matched");
  bridge.permission(request({toolCallId:"tc",kind:"other",title:"bash",rawInput:{command:"",cwd:"/work"}}),"conflict");
  bridge.permission(request({toolCallId:"tc",kind:"other",title:"bash",rawInput:{}}),"matched");
  assert.deepEqual([...bridge.pending.keys()],["matched"]);
  assert.equal(bridge.pending.get("matched").view.shell.command,"printf ok");
  bridge.mirrorDone("end_turn");
  bridge.mirrorPrompt("new turn","r2");
  bridge.permission(request({toolCallId:"tc",kind:"other",title:"bash",rawInput:{}}),"stale");
  assert.equal(bridge.pending.has("stale"),false);
});
