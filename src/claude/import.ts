import fs from "node:fs";
import path from "node:path";
import { BerundaError, errorMessage } from "../core/errors.js";
import type { ActionInfo, ActionKind, NewTurn } from "../core/transcript.js";
import { apiErrorKind, textBlocks } from "./refusal.js";
import { isObj, type Obj } from "./session.js";

/** One imported item, in order: chat text or a tool action. */
export interface ImportedTurn extends NewTurn {
  /** Full diff or command output, to be stored behind detail_ref. */
  detail?: string;
}

export interface ImportResult {
  turns: ImportedTurn[];
  /** Offset of the end of the last complete line read. */
  offset: number;
  leafUuid: string | null;
  /** Number of lines skipped because they weren't parseable. */
  skipped: number;
}

/** Tool calls that are bookkeeping, not work the other head needs to know about. */
const QUIET_TOOLS = new Set(["TodoWrite", "TodoRead", "ToolSearch", "ExitPlanMode", "EnterPlanMode", "AskUserQuestion", "Skill"]);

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
    .map((b) => (isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

/** User records that are Claude Code's own plumbing, not something the user said. */
export function isPlumbing(o: Obj, text: string): boolean {
  if (o.isMeta === true || o.isCompactSummary === true || o.isVisibleInTranscriptOnly === true) return true;
  const t = text.trimStart();
  return (
    t.startsWith("<command-name>") ||
    t.startsWith("<command-message>") ||
    t.startsWith("<local-command-stdout>") ||
    t.startsWith("<local-command-stderr>") ||
    t.startsWith("<local-command-caveat>") ||
    t.startsWith("<bash-input>") ||
    t.startsWith("<bash-stdout>") ||
    t.startsWith("<system-reminder>") ||
    t.startsWith("Caveat: The messages below") ||
    t.startsWith("[Request interrupted")
  );
}

function countPatch(patch: unknown): { added: number; removed: number; diff: string } {
  let added = 0;
  let removed = 0;
  const out: string[] = [];
  if (Array.isArray(patch)) {
    const num = (v: unknown): string => (typeof v === "number" ? String(v) : "?");
    for (const h of patch as unknown[]) {
      if (!isObj(h) || !Array.isArray(h.lines)) continue;
      out.push(`@@ -${num(h.oldStart)},${num(h.oldLines)} +${num(h.newStart)},${num(h.newLines)} @@`);
      for (const l of h.lines as unknown[]) {
        if (typeof l !== "string") continue;
        out.push(l);
        if (l.startsWith("+")) added++;
        else if (l.startsWith("-")) removed++;
      }
    }
  }
  return { added, removed, diff: out.join("\n") };
}

function exitOf(resultText: string, isError: boolean): string {
  const m = /Exit code:?\s*(-?\d+)/i.exec(resultText);
  if (m?.[1]) return `exit ${m[1]}`;
  if (/interrupted/i.test(resultText) && isError) return "interrupted";
  return isError ? "exit 1" : "exit 0";
}

function resultText(block: Obj): string {
  const c = block.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => (isObj(x) && typeof x.text === "string" ? x.text : "")).join("\n");
  return "";
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Describe one finished tool call as an action note, plus its full detail. */
export function describeTool(name: string, input: Obj, result: Obj, toolUseResult: unknown, cwd: string): { action: ActionInfo; text: string; detail?: string } | null {
  if (QUIET_TOOLS.has(name)) return null;
  const isError = result.is_error === true;
  const out = resultText(result);
  const tur = isObj(toolUseResult) ? toolUseResult : {};
  const mk = (kind: ActionKind, target: string, res: string, label: string, detail?: string) => ({
    action: { kind, target, result: res },
    text: res ? `${label} → ${res}` : label,
    ...(detail ? { detail } : {}),
  });
  switch (name) {
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const file = rel(cwd, str(input.file_path) || str(input.notebook_path) || str(tur.filePath));
      if (isError) return mk("edit", file, "failed", `Edit ${file}`, out);
      const { added, removed, diff } = countPatch(tur.structuredPatch);
      return mk("edit", file, `+${added} −${removed}`, `Edited ${file}`, diff || undefined);
    }
    case "Write": {
      const file = rel(cwd, str(input.file_path) || str(tur.filePath));
      if (isError) return mk("write", file, "failed", `Write ${file}`, out);
      const content = str(input.content);
      const created = tur.type === "create" || !Array.isArray(tur.structuredPatch) || (tur.structuredPatch as unknown[]).length === 0;
      if (created) {
        const lines = content ? content.split("\n").length : 0;
        return mk("write", file, `+${lines} −0`, `Wrote ${file}`, content);
      }
      const { added, removed, diff } = countPatch(tur.structuredPatch);
      return mk("write", file, `+${added} −${removed}`, `Wrote ${file}`, diff);
    }
    case "Bash":
    case "PowerShell": {
      const cmd = str(input.command);
      const res = exitOf(out, isError);
      const detail = [`$ ${cmd}`, str(tur.stdout) || out, str(tur.stderr)].filter(Boolean).join("\n");
      return mk("run", cmd, res, `Ran ${cmd}`, detail);
    }
    case "Read": {
      const file = rel(cwd, str(input.file_path));
      return mk("read", file, isError ? "failed" : "", `Read ${file}`);
    }
    case "Grep":
    case "Glob": {
      const pattern = str(input.pattern);
      return mk("search", pattern, isError ? "failed" : "", `Searched for ${pattern}`, out);
    }
    case "WebSearch":
    case "WebFetch": {
      const target = str(input.query) || str(input.url);
      return mk("search", target, isError ? "failed" : "", `${name === "WebSearch" ? "Searched the web for" : "Fetched"} ${target}`, out);
    }
    default: {
      const label = name.startsWith("mcp__") ? name.split("__").slice(1).join(" ") : name;
      return mk("other", label, isError ? "failed" : "", `Used ${label}`, out || undefined);
    }
  }
}

/**
 * Read new records from a Claude Code session file, starting at `offset`.
 * Only complete lines are consumed; a partial final line waits for the next read.
 */
export function importSession(file: string, offset: number, cwd: string): ImportResult {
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
    throw new BerundaError("claude-import", `Cannot read Claude's session file ${file}: ${errorMessage(err)}`, "claude.injection");
  }
  const turns: ImportedTurn[] = [];
  const pending = new Map<string, { name: string; input: Obj }>();
  let leafUuid: string | null = null;
  let skipped = 0;
  let consumed = 0;
  let pos = 0;
  // Assistant replies are split into one record per content block; join text blocks of one reply.
  let lastAssistantMsgId: string | null = null;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) break;
    const raw = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    consumed = pos;
    if (!raw.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(raw);
    } catch {
      skipped++;
      continue;
    }
    if (!isObj(o) || (o.type !== "user" && o.type !== "assistant") || o.isSidechain === true) continue;
    if (typeof o.uuid === "string") leafUuid = o.uuid;
    const msg = isObj(o.message) ? o.message : {};
    const ts = typeof o.timestamp === "string" ? o.timestamp : new Date().toISOString();
    if (o.type === "assistant" && o.isApiErrorMessage === true) {
      // Claude Code's own notices (limits, network errors) are not Claude's words. A
      // Usage Policy block is kept, flagged, so it is never carried to another head.
      lastAssistantMsgId = null;
      if (apiErrorKind(o) === "refusal") turns.push({ role: "assistant", head: "claude", text: textBlocks(msg), seen_by: ["claude"], refusal: true, ts });
      continue;
    }
    if (o.type === "assistant") {
      const msgId = typeof msg.id === "string" ? msg.id : null;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const b of blocks) {
        if (!isObj(b)) continue;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          const prev = turns.at(-1);
          if (prev && prev.role === "assistant" && msgId !== null && msgId === lastAssistantMsgId) prev.text += "\n\n" + b.text;
          else turns.push({ role: "assistant", head: "claude", text: b.text, seen_by: ["claude"], ts });
          lastAssistantMsgId = msgId;
        } else if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
          pending.set(b.id, { name: b.name, input: isObj(b.input) ? b.input : {} });
          lastAssistantMsgId = null;
        }
        // thinking and redacted_thinking blocks are never imported
      }
      continue;
    }
    // user record
    lastAssistantMsgId = null;
    const content = msg.content;
    if (Array.isArray(content) && content.some((b) => isObj(b) && b.type === "tool_result")) {
      for (const b of content) {
        if (!isObj(b) || b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        const call = pending.get(b.tool_use_id);
        if (!call) continue;
        pending.delete(b.tool_use_id);
        const d = describeTool(call.name, call.input, b, o.toolUseResult, cwd);
        if (!d) continue;
        turns.push({ role: "action", head: "claude", text: d.text, action: d.action, seen_by: ["claude"], ts, ...(d.detail ? { detail: d.detail } : {}) });
      }
      continue;
    }
    const text = textOf(content);
    if (!text.trim() || isPlumbing(o, text)) continue;
    turns.push({ role: "user", text, seen_by: ["claude"], ts });
  }
  return { turns, offset: start + consumed, leafUuid, skipped };
}
