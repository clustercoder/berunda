import fs from "node:fs";
import path from "node:path";
import type { ImportedTurn } from "../claude/import.js";
import { isObj, type Obj } from "../claude/session.js";
import { BerundaError, errorMessage } from "../core/errors.js";
import type { ActionInfo, ActionKind } from "../core/transcript.js";

/**
 * Codex's rollout files, as written by Codex CLI 0.180 (inspected Dec 2026).
 * Every finished step is an `event_msg` of type `item_completed` whose `item`
 * is one of:
 *   UserMessage      { content: [{ type: "text", text }] }
 *   AgentMessage     { content: [{ type: "Text", text }], phase: "commentary" | "final_answer" }
 *   CommandExecution { command: [shell, "-lc", script], exit_code, aggregated_output, parsed_cmd }
 *   FileChange       { changes: { <abs path>: { type: "add", content } | { type: "update", unified_diff, move_path } | { type: "delete" } }, status }
 * Older rollouts have no item_completed records; there `event_msg` user_message /
 * agent_message (payload.message) carry the chat.
 */

export interface CodexImportResult {
  turns: ImportedTurn[];
  /** Offset of the end of the last complete line read. */
  offset: number;
  skipped: number;
}

function rel(cwd: string, p: string): string {
  if (!p) return p;
  let real = cwd;
  try {
    real = fs.realpathSync.native(cwd);
  } catch {
    // keep cwd
  }
  for (const base of [cwd, real]) {
    const r = path.relative(base, p);
    if (r && !r.startsWith("..") && !path.isAbsolute(r)) return r.split(path.sep).join("/");
  }
  return p;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isObj(b) && typeof b.text === "string" && (b.type === "text" || b.type === "Text" || b.type === "output_text" || b.type === "input_text") ? b.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

/** Text Codex itself adds to the user side: environment and instruction blocks. */
function isPlumbing(text: string): boolean {
  const t = text.trimStart();
  return /^<(environment_context|user_instructions|permissions|collaboration_mode|turn_aborted|user_shell_command|skill)\b/.test(t);
}

/** The script of `[shell, "-lc", script]`, or the whole command joined. */
export function commandText(command: unknown): string {
  if (typeof command === "string") return command;
  if (!Array.isArray(command)) return "";
  const parts = command.filter((x): x is string => typeof x === "string");
  if (parts.length >= 3 && /(^|[\\/])(ba|z|fi|da|k)?sh(\.exe)?$|powershell|pwsh|cmd(\.exe)?$/i.test(parts[0] ?? "") && /^(-l?c|-Command|\/c)$/i.test(parts[1] ?? "")) return parts.slice(2).join(" ");
  return parts.join(" ");
}

function countDiff(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    if (l.startsWith("+")) added++;
    else if (l.startsWith("-")) removed++;
  }
  return { added, removed };
}

type Action = { action: ActionInfo; text: string; detail?: string };

function mk(kind: ActionKind, target: string, result: string, label: string, detail?: string): Action {
  return { action: { kind, target, result }, text: result ? `${label} → ${result}` : label, ...(detail ? { detail } : {}) };
}

/** Action notes for one finished Codex item (none for chat items). */
export function describeItem(item: Obj, cwd: string): Action[] {
  const status = typeof item.status === "string" ? item.status : "completed";
  const failed = status !== "completed";
  switch (item.type) {
    case "CommandExecution": {
      const cmd = commandText(item.command);
      const exit = typeof item.exit_code === "number" ? `exit ${item.exit_code}` : failed ? status : "exit 0";
      const output = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
      const parsed = Array.isArray(item.parsed_cmd) ? item.parsed_cmd.filter(isObj) : [];
      // Commands Codex itself recognised as plain reads become read notes.
      if (parsed.length > 0 && parsed.every((p) => p.type === "read") && !failed) {
        return parsed.map((p) => {
          const file = rel(cwd, typeof p.path === "string" ? p.path : typeof p.name === "string" ? p.name : cmd);
          return mk("read", file, "", `Read ${file}`);
        });
      }
      if (parsed.length > 0 && parsed.every((p) => p.type === "search") && !failed) {
        const q = parsed.map((p) => (typeof p.query === "string" ? p.query : "")).filter(Boolean).join(", ") || cmd;
        return [mk("search", q, "", `Searched for ${q}`, output || undefined)];
      }
      return [mk("run", cmd, exit, `Ran ${cmd}`, [`$ ${cmd}`, output].filter(Boolean).join("\n"))];
    }
    case "FileChange": {
      const changes = isObj(item.changes) ? item.changes : {};
      const out: Action[] = [];
      for (const [file, ch] of Object.entries(changes)) {
        if (!isObj(ch)) continue;
        const name = rel(cwd, file);
        if (failed) {
          out.push(mk("edit", name, "failed", `Edit ${name}`));
          continue;
        }
        if (ch.type === "add") {
          const content = typeof ch.content === "string" ? ch.content : "";
          const lines = content ? content.replace(/\n$/, "").split("\n").length : 0;
          out.push(mk("write", name, `+${lines} −0`, `Wrote ${name}`, content));
        } else if (ch.type === "delete") {
          out.push(mk("edit", name, "deleted", `Deleted ${name}`));
        } else {
          const diff = typeof ch.unified_diff === "string" ? ch.unified_diff : "";
          const { added, removed } = countDiff(diff);
          const moved = typeof ch.move_path === "string" && ch.move_path ? ` (moved to ${rel(cwd, ch.move_path)})` : "";
          out.push(mk("edit", name, `+${added} −${removed}`, `Edited ${name}${moved}`, diff || undefined));
        }
      }
      return out;
    }
    case "WebSearch": {
      const q = typeof item.query === "string" ? item.query : "";
      return [mk("search", q, failed ? "failed" : "", `Searched the web for ${q}`)];
    }
    case "McpToolCall": {
      const label = [item.server, item.tool].filter((x) => typeof x === "string").join(" ") || "an MCP tool";
      return [mk("other", label, failed ? "failed" : "", `Used ${label}`)];
    }
    default:
      return [];
  }
}

/**
 * Read new records from a Codex rollout file, starting at `offset`. Only
 * complete lines are consumed; a partial final line waits for the next read.
 */
export function importRollout(file: string, offset: number, cwd: string): CodexImportResult {
  let buf: Buffer;
  let start: number;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      start = Math.min(offset, size);
      buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    throw new BerundaError("codex-import", `Cannot read Codex's session file ${file}: ${errorMessage(err)}`, "codex.binary");
  }
  const records: Obj[] = [];
  let skipped = 0;
  let consumed = 0;
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) break;
    const raw = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    consumed = pos;
    if (!raw.trim()) continue;
    try {
      const o: unknown = JSON.parse(raw);
      if (isObj(o)) records.push(o);
    } catch {
      skipped++;
    }
  }
  const events = records.filter((o) => o.type === "event_msg" && isObj(o.payload)).map((o) => ({ ts: typeof o.timestamp === "string" ? o.timestamp : new Date().toISOString(), p: o.payload as Obj }));
  const typed = events.some((e) => e.p.type === "item_completed");
  const turns: ImportedTurn[] = [];
  const say = (role: "user" | "assistant", text: string, ts: string): void => {
    if (!text.trim()) return;
    if (role === "user") {
      if (isPlumbing(text)) return;
      turns.push({ role: "user", text, seen_by: ["codex"], ts });
      return;
    }
    const prev = turns.at(-1);
    if (prev && prev.role === "assistant") prev.text += "\n\n" + text;
    else turns.push({ role: "assistant", head: "codex", text, seen_by: ["codex"], ts });
  };
  for (const { ts, p } of events) {
    if (typed) {
      if (p.type !== "item_completed" || !isObj(p.item)) continue;
      const item = p.item;
      if (item.type === "UserMessage") say("user", textOf(item.content), ts);
      else if (item.type === "AgentMessage") say("assistant", textOf(item.content), ts);
      else for (const a of describeItem(item, cwd)) turns.push({ role: "action", head: "codex", text: a.text, action: a.action, seen_by: ["codex"], ts, ...(a.detail ? { detail: a.detail } : {}) });
    } else if (p.type === "user_message" && typeof p.message === "string") {
      say("user", p.message, ts);
    } else if (p.type === "agent_message" && typeof p.message === "string") {
      say("assistant", p.message, ts);
    }
  }
  return { turns, offset: start + consumed, skipped };
}

/** The last assistant reply in a rollout (for doctor and tests). */
export function lastCodexReply(file: string, cwd: string): string {
  const r = importRollout(file, 0, cwd);
  return [...r.turns].reverse().find((t) => t.role === "assistant")?.text ?? "";
}
