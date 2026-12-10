#!/usr/bin/env node
// Make a small, scrubbed Claude Code session fixture from a real session file.
// Keeps the real record *structure* (envelope keys, block types, toolUseResult
// shapes) and replaces every piece of content, path and identifier with
// synthetic values. Account, request and routing metadata are dropped.
//
//   node scripts/scrub-claude-session.mjs <real-session.jsonl> > test/fixtures/claude/sample-session.jsonl
import fs from "node:fs";

const src = process.argv[2];
if (!src) {
  console.error("usage: scrub-claude-session.mjs <session.jsonl>");
  process.exit(2);
}
const records = fs.readFileSync(src, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const CWD = "/home/dev/sample-project";
const SESSION = "11111111-2222-4333-8444-555555555555";
let n = 0;
const fakeUuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const DROP_KEYS = ["serverClassifierRequest", "serverClassifierContext", "requestId", "requestRef", "permissionDecision", "wireToolInputs", "wireIngestContext", "promptId", "turnPromptId", "session_id", "origin", "advisorModel", "toolInputStreamMs", "apiBlockIndex", "promptCacheRequested", "madeBy", "thinkingDurationMs", "sourceToolAssistantUUID"];

const SYNTH = {
  Read: { input: { file_path: `${CWD}/src/auth.py` }, result: "1\tdef login(user, password):\n2\t    ...", tur: { type: "text", file: { filePath: `${CWD}/src/auth.py`, content: "def login(user, password):\n    ...", numLines: 2, startLine: 1, totalLines: 2 } } },
  Edit: {
    input: { file_path: `${CWD}/src/auth.py`, old_string: "    ...", new_string: "    if limiter.blocked(user):\n        return None\n    ...", replace_all: false },
    result: `The file ${CWD}/src/auth.py has been updated.`,
    tur: { filePath: `${CWD}/src/auth.py`, oldString: "    ...", newString: "    if limiter.blocked(user):\n        return None\n    ...", originalFile: "def login(user, password):\n    ...", structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 4, lines: [" def login(user, password):", "+    if limiter.blocked(user):", "+        return None", "     ..."] }], userModified: false, replaceAll: false },
  },
  Write: { input: { file_path: `${CWD}/src/limiter.py`, content: "LOGIN_MAX_ATTEMPTS = 5\n\ndef blocked(user):\n    return False\n" }, result: `File created successfully at: ${CWD}/src/limiter.py`, tur: { type: "create", filePath: `${CWD}/src/limiter.py`, content: "LOGIN_MAX_ATTEMPTS = 5\n\ndef blocked(user):\n    return False\n", structuredPatch: [], originalFile: null } },
  Bash: { input: { command: "npm test", description: "Run tests" }, result: "Exit code 1\n1 failing: rate limit resets", isError: true, tur: { stdout: "1 failing: rate limit resets", stderr: "", interrupted: false, isImage: false, noOutputExpected: false } },
  Grep: { input: { pattern: "LOGIN_MAX_ATTEMPTS" }, result: "src/limiter.py", tur: { mode: "files_with_matches", filenames: ["src/limiter.py"], numFiles: 1 } },
};

function scrubEnvelope(r, parent) {
  const o = { ...r };
  for (const k of DROP_KEYS) delete o[k];
  for (const k of Object.keys(o)) if (k.startsWith("attribution")) delete o[k];
  if (o.message && typeof o.message === "object") for (const k of Object.keys(o.message)) if (k.startsWith("attribution")) delete o.message[k];
  o.uuid = fakeUuid();
  o.parentUuid = parent;
  o.sessionId = SESSION;
  o.cwd = CWD;
  if ("gitBranch" in o) o.gitBranch = "main";
  o.isSidechain = false;
  return o;
}

const out = [];
let parent = null;
const push = (o) => { out.push(o); parent = o.uuid; };
const idMap = new Map();

const used = new Set();
const isToolResult = (r) => r.type === "user" && Array.isArray(r.message?.content) && r.message.content.some((b) => b.type === "tool_result");
const firstUser = records.find((r) => r.type === "user" && !r.isSidechain && typeof r.message?.content === "string" && !r.isMeta);

// metadata the importer must ignore
out.push({ type: "permission-mode", permissionMode: "default", sessionId: SESSION });
if (firstUser) {
  const o = scrubEnvelope(firstUser, parent);
  o.message = { role: "user", content: "Add rate limiting to login in src/auth.py and run the tests." };
  push(o);
}
out.push({ type: "file-history-snapshot", messageId: fakeUuid(), snapshot: { messageId: fakeUuid(), trackedFileBackups: {}, timestamp: firstUser?.timestamp ?? "2026-12-10T09:00:00.000Z" }, isSnapshotUpdate: false });
const thinking = records.find((r) => r.type === "assistant" && !r.isSidechain && r.message?.content?.[0]?.type === "thinking");
if (thinking) {
  const o = scrubEnvelope(thinking, parent);
  o.message = { ...thinking.message, id: "msg_sample_0001", content: [{ type: "thinking", thinking: "[private reasoning, never imported]", signature: "c2lnbmF0dXJl" }], usage: { input_tokens: 0, output_tokens: 0 } };
  push(o);
}
const assistantText = records.find((r) => r.type === "assistant" && !r.isSidechain && r.message?.content?.[0]?.type === "text");
const addText = (msgId, text) => {
  if (!assistantText) return;
  const o = scrubEnvelope(assistantText, parent);
  o.message = { ...assistantText.message, id: msgId, content: [{ type: "text", text }], stop_reason: "tool_use", usage: { input_tokens: 0, output_tokens: 0 } };
  push(o);
};
addText("msg_sample_0001", "I'll start by reading the login code.");
for (const tool of ["Read", "Grep", "Write", "Edit", "Bash"]) {
  const call = records.find((r) => r.type === "assistant" && !r.isSidechain && r.message?.content?.[0]?.type === "tool_use" && r.message.content[0].name === tool && !used.has(r));
  if (!call) continue;
  used.add(call);
  const toolId = call.message.content[0].id;
  const result = records.find((r) => isToolResult(r) && r.message.content[0].tool_use_id === toolId);
  if (!result) continue;
  const fakeTool = `toolu_sample_${tool.toLowerCase()}`;
  idMap.set(toolId, fakeTool);
  const c = scrubEnvelope(call, parent);
  const s = SYNTH[tool];
  c.message = { ...call.message, id: `msg_sample_${tool.toLowerCase()}`, content: [{ type: "tool_use", id: fakeTool, name: tool, input: s.input }], usage: { input_tokens: 0, output_tokens: 0 } };
  delete c.message.content[0].caller;
  push(c);
  const u = scrubEnvelope(result, parent);
  u.message = { role: "user", content: [{ tool_use_id: fakeTool, type: "tool_result", content: s.result, is_error: s.isError === true }] };
  u.toolUseResult = s.tur;
  push(u);
  if (tool === "Write") addText("msg_sample_0002", "Now I'll wire the limiter into login.");
}
addText("msg_sample_0003", "One test fails because the limiter isn't reset between tests. I'm Claude, and I'd fix the fixture next.");
// A slash-command echo and a user follow-up, as Claude Code writes them.
if (firstUser) {
  const meta = scrubEnvelope(firstUser, parent);
  meta.isMeta = true;
  meta.message = { role: "user", content: "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>" };
  push(meta);
  const follow = scrubEnvelope(firstUser, parent);
  follow.message = { role: "user", content: "What was the attempt limit we picked?" };
  push(follow);
}
addText("msg_sample_0004", "LOGIN_MAX_ATTEMPTS = 5.");
out.push({ type: "last-prompt", lastPrompt: "What was the attempt limit we picked?", leafUuid: parent, sessionId: SESSION });
out.push({ type: "ai-title", aiTitle: "Rate limit login", sessionId: SESSION });
process.stdout.write(out.map((o) => JSON.stringify(o)).join("\n") + "\n");
