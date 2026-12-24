#!/usr/bin/env node
// Make a small, scrubbed Codex rollout fixture from a real rollout file.
// Keeps the record *structure* (session_meta, event_msg item_completed items,
// response_item messages and tool calls) and drops what's personal or bulky:
// account ids, base and developer instructions, environment context, token
// and rate-limit records, world state. The working folder becomes a fixed path.
//
//   node scripts/scrub-codex-rollout.mjs <rollout.jsonl> > test/fixtures/codex/<name>.jsonl
import fs from "node:fs";

const src = process.argv[2];
if (!src) {
  console.error("usage: scrub-codex-rollout.mjs <rollout.jsonl>");
  process.exit(2);
}
const CWD = "/home/dev/sample-project";
const records = fs.readFileSync(src, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const meta = records.find((r) => r.type === "session_meta");
const realCwd = meta?.payload?.cwd ?? "";
const ID = "00000000-0000-7000-8000-000000000001";
const ids = new Map();
const fake = (v) => {
  if (!ids.has(v)) ids.set(v, `id_${String(ids.size + 1).padStart(4, "0")}`);
  return ids.get(v);
};
const scrubString = (s) => (realCwd ? s.split(realCwd).join(CWD) : s).split(meta?.payload?.id ?? "\u0000").join(ID);
const scrub = (v, key = "") => {
  if (typeof v === "string") {
    if (/^(id|call_id|turn_id|root_turn_id|thread_id|response_id|process_id|revision|message_id|client_id)$/.test(key)) return fake(v);
    return scrubString(v);
  }
  if (Array.isArray(v)) return v.map((x) => scrub(x, key));
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (/^(creator_user_id|creator_account_id|internal_chat_message_metadata_passthrough|rate_limits|base_instructions|runtime_workspace_roots|context_window)$/.test(k)) continue;
      o[k] = scrub(x, k);
    }
    // the changes map is keyed by absolute path
    if (key === "changes") return Object.fromEntries(Object.entries(o).map(([p, c]) => [scrubString(p), c]));
    return o;
  }
  return v;
};
const keep = records.filter((r) => {
  if (["world_state", "turn_context", "token_usage_record"].includes(r.type)) return false;
  const p = r.payload ?? {};
  if (r.type === "event_msg" && ["token_count", "thread_settings_applied"].includes(p.type)) return false;
  if (r.type === "response_item" && (p.type === "additional_tools" || p.role === "developer")) return false;
  if (r.type === "response_item" && p.role === "user" && JSON.stringify(p.content ?? "").includes("<environment_context>")) return false;
  return true;
});
for (const r of keep) {
  const o = scrub(r);
  if (o.type === "session_meta") o.payload = { ...o.payload, id: ID, session_id: ID, cwd: CWD };
  process.stdout.write(JSON.stringify(o) + "\n");
}
