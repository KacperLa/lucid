#!/usr/bin/env node
// Stream-json stand-in for an Orchestrator process. A stop prompt stays open
// until SIGINT, then reports SUCCESS or ERROR instead of CANCELED so Lucid has
// to remember that the user already cancelled the turn.
import readline from "node:readline";

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
let stopStatus = "";

process.on("SIGINT", () => {
  if (!stopStatus) return;
  const status = stopStatus;
  stopStatus = "";
  const result = { status };
  if (status === "ERROR") result.error = "interrupted";
  send({ event: "result", result });
});

const lines = readline.createInterface({ input: process.stdin });
for await (const line of lines) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg?.event !== "user") continue;
  const content = String(msg.message?.content || "");
  if (content.includes("Wait for stop")) {
    stopStatus = content.includes("as error") ? "ERROR" : "SUCCESS";
    send({
      event: "step_update",
      step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "working" },
    });
    continue;
  }
  send({
    event: "step_update",
    step_update: { step_type: "agent_response", state: "DONE", text_delta: content },
  });
  send({ event: "result", result: { status: "SUCCESS" } });
}
