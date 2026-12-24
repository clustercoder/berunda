#!/usr/bin/env node
// Stand-in for the claude binary in automated tests. It reads and writes
// session files in the real record format (see test/fixtures/claude/) and,
// when FAKE_CLAUDE_PLAN names a JSON file, acts out that plan: the user says
// something, Claude edits a file and replies, recalling the earliest user turn.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const VERSION = "2.1.341";
if (args[0] === "--version") { console.log(`${VERSION} (Claude Code)`); process.exit(0); }
if (args[0] === "--help") { console.log("Usage: claude [options]\n  --session-id <uuid>\n  -r, --resume [value]\n  --fork-session"); process.exit(0); }
if (args[0] === "auth" && args[1] === "status") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }

const opt = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
const resume = opt("--resume");
const fork = args.includes("--fork-session");
const sessionId = opt("--session-id");
const flagged = new Set(["--resume", "--session-id"]);
const prompt = args.filter((a, i) => !a.startsWith("--") && !flagged.has(args[i - 1])).at(-1) ?? null;
const cwd = process.cwd();
const home = process.env.CLAUDE_CONFIG_DIR;
const dir = path.join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
fs.mkdirSync(dir, { recursive: true });
const fileFor = (id) => path.join(dir, `${id}.jsonl`);

function readRecords(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
let id = sessionId ?? resume;
let records = [];
if (resume) {
  if (!fs.existsSync(fileFor(resume))) { console.error(`No conversation found with session ID: ${resume}`); process.exit(1); }
  records = readRecords(fileFor(resume));
  for (const r of records) if ((r.type === "user" || r.type === "assistant") && (!r.uuid || !("parentUuid" in r))) { console.error("bad record"); process.exit(1); }
  if (fork) { id = sessionId ?? crypto.randomUUID(); fs.copyFileSync(fileFor(resume), fileFor(id)); }
}
const file = fileFor(id);
const chain = records.filter((r) => (r.type === "user" || r.type === "assistant") && !r.isSidechain);
let parent = chain.at(-1)?.uuid ?? null;
const textOf = (r) => typeof r.message.content === "string" ? r.message.content : r.message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
const base = () => ({ parentUuid: parent, isSidechain: false, userType: "external", entrypoint: "cli", cwd, sessionId: id, version: VERSION, gitBranch: "main", timestamp: new Date().toISOString() });
const write = (rec) => { const uuid = crypto.randomUUID(); fs.appendFileSync(file, JSON.stringify({ ...base(), ...rec, uuid }) + "\n"); parent = uuid; return uuid; };
const user = (content, extra = {}) => write({ type: "user", message: { role: "user", content }, ...extra });
let msgN = 0;
const assistant = (content, stop = "end_turn") => write({ type: "assistant", message: { model: "claude-opus-5-5", id: `msg_fake_${++msgN}`, type: "message", role: "assistant", content, stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } } });

const firstUser = chain.find((r) => r.type === "user" && typeof r.message.content === "string");
const recall = firstUser ? `The first thing you told me was: "${textOf(firstUser).split("\n")[0]}"` : "This is the start of our conversation.";
fs.writeFileSync(path.join(home, "last-history.json"), JSON.stringify(chain.map((r) => ({ role: r.type, text: textOf(r) }))));

if (fork) {
  user(prompt ?? "");
  assistant([{ type: "text", text: `We worked through ${chain.length} turns. ${recall}` }]);
  console.log("(fake claude: summary written)");
  process.exit(0);
}
if (prompt) {
  user(prompt);
  assistant([{ type: "text", text: `Picking up from the recap. ${recall}` }]);
}
const planFile = process.env.FAKE_CLAUDE_PLAN;
const plan = planFile && fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, "utf8")) : null;
if (plan && (plan.refuse || plan.limit)) {
  // Claude blocks the request and, like the real one, keeps running until told otherwise.
  user(plan.userSays);
  if (plan.refuse) assistant([{ type: "text", text: plan.reply ?? "I can't help with that request." }]);
  else write({ type: "assistant", isApiErrorMessage: true, error: "rate_limit", apiErrorStatus: 429, message: { model: "<synthetic>", id: `msg_fake_${++msgN}`, type: "message", role: "assistant", content: [{ type: "text", text: "You've hit your 5-hour limit · resets 5pm" }], stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 } } });
  fs.writeFileSync(path.join(home, "blocked-pid"), String(process.pid));
  await new Promise((r) => setTimeout(r, plan.waitMs ?? 20000));
  fs.writeFileSync(path.join(home, "exited-on-its-own"), "1");
  process.exit(0);
}
if (plan) {
  user(plan.userSays);
  assistant([{ type: "thinking", thinking: "secret reasoning", signature: "x" }]);
  assistant([{ type: "text", text: plan.before ?? "Editing the file now." }]);
  const target = path.join(cwd, plan.edit.file);
  const old = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
  fs.writeFileSync(target, old + plan.edit.add + "\n");
  const toolId = `toolu_${crypto.randomBytes(6).toString("hex")}`;
  assistant([{ type: "tool_use", id: toolId, name: "Edit", input: { file_path: target, old_string: old, new_string: old + plan.edit.add + "\n" } }], "tool_use");
  user([{ tool_use_id: toolId, type: "tool_result", content: `The file ${target} has been updated.`, is_error: false }], {
    toolUseResult: { filePath: target, structuredPatch: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [`+${plan.edit.add}`] }] },
  });
  const bashId = `toolu_${crypto.randomBytes(6).toString("hex")}`;
  assistant([{ type: "tool_use", id: bashId, name: "Bash", input: { command: "cat " + plan.edit.file } }], "tool_use");
  user([{ tool_use_id: bashId, type: "tool_result", content: plan.edit.add, is_error: false }], { toolUseResult: { stdout: plan.edit.add, stderr: "" } });
  assistant([{ type: "text", text: `${plan.after ?? "Done."} ${recall}` }]);
}
fs.appendFileSync(file, JSON.stringify({ type: "last-prompt", lastPrompt: "x", sessionId: id }) + "\n");
console.log("(fake claude exited)");
