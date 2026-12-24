#!/usr/bin/env node
// Stand-in for the codex binary in automated tests. It writes rollout files in
// the real Codex CLI 0.180 record format (see test/fixtures/codex/) under
// $CODEX_HOME/sessions/YYYY/MM/DD/, and when FAKE_CODEX_PLAN names a JSON file it
// acts out that plan: the user says something, Codex writes a file, runs a
// command and replies, recalling the first "Me:" line of the recap it was given.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.180.0"); process.exit(0); }
if (args[0] === "--help") { console.log("Codex CLI\n\nCommands:\n  exec    Run Codex non-interactively\n  login   Manage login\n  resume  Resume a previous interactive session\n"); process.exit(0); }
if (args[0] === "login" && args[1] === "status") { console.log("Logged in using ChatGPT"); process.exit(0); }

const home = process.env.CODEX_HOME;
const cwd = fs.realpathSync.native(process.cwd());
const now = () => new Date().toISOString();
let ordinal = 0;
let file;
let id;
let prompt;
if (args[0] === "resume") {
  id = args[1];
  prompt = args[2] ?? null;
  const root = path.join(home, "sessions");
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  file = walk(root).find((f) => f.endsWith(`-${id}.jsonl`));
  if (!file) { console.error(`No saved session found with ID ${id}`); process.exit(1); }
  ordinal = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
} else {
  prompt = args[0] ?? null;
  id = crypto.randomUUID();
  const d = new Date();
  const dir = path.join(home, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, `rollout-${d.toISOString().slice(0, 19).replace(/:/g, "-")}-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ timestamp: now(), type: "session_meta", payload: { session_id: id, id, timestamp: now(), cwd, originator: "codex-tui", cli_version: "0.180.0", source: "vscode", model_provider: "openai", history_mode: "paginated" } }) + "\n");
}
const rec = (type, payload) => fs.appendFileSync(file, JSON.stringify({ timestamp: now(), ordinal: ++ordinal, type, payload }) + "\n");
const item = (it) => rec("event_msg", { type: "item_completed", thread_id: id, turn_id: "t", item: { id: crypto.randomUUID(), ...it } });
const user = (text) => item({ type: "UserMessage", content: [{ type: "text", text, text_elements: [] }] });
const agent = (text, phase = "final_answer") => item({ type: "AgentMessage", content: [{ type: "Text", text }], phase });

let recap = prompt ?? "";
// A long recap travels as a file in the project: read it like Codex would.
const ref = /^Our conversation so far is in (\S+)\./.exec(recap)?.[1];
if (ref) recap = fs.readFileSync(path.join(cwd, ref), "utf8");
fs.writeFileSync(path.join(home, "last-prompt.txt"), recap);
const firstMe = /^Me: (.*)$/m.exec(recap)?.[1];
const recall = firstMe ? `The first thing you told me was: "${firstMe}"` : "This is the start of our conversation.";

if (prompt) {
  rec("event_msg", { type: "task_started", turn_id: "t" });
  user(prompt);
  agent(`Picking up from the recap. ${recall}`);
  rec("event_msg", { type: "task_complete", turn_id: "t" });
}
const planFile = process.env.FAKE_CODEX_PLAN;
const plan = planFile && fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, "utf8")) : null;
if (plan && (plan.refuse || plan.limit)) {
  // Codex declines (or hits its usage limit) and, like the real one, keeps running until told otherwise.
  rec("event_msg", { type: "task_started", turn_id: "r" });
  user(plan.userSays);
  if (plan.refuse) agent(plan.reply ?? "I can't help with that.");
  else rec("event_msg", { type: "error", message: "You've hit your usage limit. Try again at 5:00 PM." });
  rec("event_msg", { type: "task_complete", turn_id: "r" });
  fs.writeFileSync(path.join(home, "blocked-pid"), String(process.pid));
  await new Promise((r) => setTimeout(r, plan.waitMs ?? 20000));
  fs.writeFileSync(path.join(home, "exited-on-its-own"), "1");
  process.exit(0);
}
if (plan) {
  user(plan.userSays);
  agent(plan.before ?? "Writing the file now.", "commentary");
  const target = path.join(cwd, plan.write.file);
  fs.writeFileSync(target, plan.write.content);
  item({ type: "FileChange", changes: { [target]: { type: "add", content: plan.write.content } }, status: "completed", stdout: "Success.", stderr: "" });
  item({ type: "CommandExecution", command: ["/bin/zsh", "-lc", `cat ${plan.write.file}`], cwd: `file://${cwd}`, parsed_cmd: [{ type: "unknown", cmd: `cat ${plan.write.file}` }], status: "completed", aggregated_output: plan.write.content, exit_code: 0 });
  agent(`${plan.after ?? "Done."} ${recall}`);
}
console.log("(fake codex exited)");
