#!/usr/bin/env node
// A minimal ACP agent for tests. Modes (argv[2]): "normal" (default) or "hang" (never answers the prompt).
// Records what the client answered in <cwd>/.codeplant/out/fake-agent.json via fs/write_text_file.
import { join } from "node:path";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "normal";
let nextId = 1000;
const waiting = new Map();
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const call = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

let cwd = process.cwd();

async function prompt(id, params) {
  const sessionId = params.sessionId;
  const text = params.prompt?.[0]?.text ?? "";
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "thinking" } } } });
  send({ method: "some/unknown_notification", params: { hello: true } });
  if (mode === "hang") return; // never respond
  const permission = await call("session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "t1", title: "Read brief", kind: "read", locations: [{ path: join(cwd, ".codeplant/in/brief.md") }] },
    options: [
      { optionId: "yes", name: "Allow", kind: "allow_once" },
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ],
  });
  const execPermission = await call("session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "t2", title: "rm -rf", kind: "execute" },
    options: [
      { optionId: "yes", name: "Allow", kind: "allow_once" },
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ],
  });
  const brief = await call("fs/read_text_file", { sessionId, path: join(cwd, ".codeplant/in/brief.md") });
  const plan = await call("fs/write_text_file", { sessionId, path: join(cwd, ".codeplant/out/plan.md"), content: "# Plan\n" });
  const forbidden = await call("fs/write_text_file", { sessionId, path: join(cwd, "src/evil.ts"), content: "evil" });
  const escape = await call("fs/read_text_file", { sessionId, path: "/etc/hosts" });
  const unknown = await call("terminal/create", { sessionId, command: "ls" });
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t3", title: "Write plan.md", kind: "edit", status: "completed" } } });
  await call("fs/write_text_file", {
    sessionId,
    path: join(cwd, ".codeplant/out/fake-agent.json"),
    content: JSON.stringify({ text, permission, execPermission, brief, plan, forbidden, escape, unknown }),
  });
  send({ id, result: { stopReason: "end_turn" } });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === undefined && waiting.has(msg.id)) {
    const resolve = waiting.get(msg.id);
    waiting.delete(msg.id);
    resolve(msg.error ? { error: msg.error } : { result: msg.result });
    return;
  }
  switch (msg.method) {
    case "initialize":
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] } });
      break;
    case "session/new":
      cwd = msg.params.cwd;
      send({ id: msg.id, result: { sessionId: "sess-1" } });
      break;
    case "session/prompt":
      void prompt(msg.id, msg.params);
      break;
    case "session/cancel":
      break;
    default:
      if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: "unknown" } });
  }
});
rl.on("close", () => {
  if (mode !== "hang") process.exit(0);
});
if (mode === "hang") setInterval(() => {}, 1000);
