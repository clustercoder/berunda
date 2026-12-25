import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BerundaError, errorMessage } from "../core/errors.js";
import { FALLBACK_MARKER, type FallbackMeta } from "../core/fallback-inject.js";
import type { Head } from "../core/transcript.js";
import type { ChatMessage } from "../handoff/render.js";

/**
 * Claude Code keeps each conversation as JSON lines in
 * ~/.claude/projects/<project-dir>/<session-id>.jsonl. Conversation records
 * (type "user" / "assistant") form a chain through uuid → parentUuid; many
 * other record types (metadata, snapshots, titles) sit alongside and are
 * ignored here. The format is undocumented, so BERUNDA only writes into a file
 * whose records it fully recognizes.
 */

export function claudeHome(env = process.env): string {
  return env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
}

/** Claude Code's folder name for a project: every non-alphanumeric character becomes "-". */
export function projectKey(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Claude Code names the folder after the real path of its working directory (symlinks resolved). */
export function realCwd(cwd: string): string {
  try {
    return fs.realpathSync.native(cwd);
  } catch {
    return cwd;
  }
}

export function sessionPath(cwd: string, sessionId: string, env = process.env): string {
  return path.join(claudeHome(env), "projects", projectKey(realCwd(cwd)), `${sessionId}.jsonl`);
}

/** Locate a session file, also looking in other project folders (e.g. after a path-case change). */
export function findSessionFile(cwd: string, sessionId: string, env = process.env): string | null {
  const direct = sessionPath(cwd, sessionId, env);
  if (fs.existsSync(direct)) return direct;
  const literal = path.join(claudeHome(env), "projects", projectKey(cwd), `${sessionId}.jsonl`);
  if (fs.existsSync(literal)) return literal;
  const root = path.join(claudeHome(env), "projects");
  let dirs: string[];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const f = path.join(root, d, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

export type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Fields every conversation record has had in the formats BERUNDA was built against. */
const ENVELOPE: [string, (v: unknown) => boolean][] = [
  ["type", (v) => v === "user" || v === "assistant"],
  ["uuid", (v) => typeof v === "string"],
  ["parentUuid", (v) => v === null || typeof v === "string"],
  ["isSidechain", (v) => typeof v === "boolean"],
  ["sessionId", (v) => typeof v === "string"],
  ["timestamp", (v) => typeof v === "string"],
  ["cwd", (v) => typeof v === "string"],
  ["version", (v) => typeof v === "string"],
  ["message", isObj],
];

export const KNOWN_BLOCKS = new Set([
  "text",
  "thinking",
  "redacted_thinking",
  "tool_use",
  "tool_result",
  "image",
  "document",
  "server_tool_use",
  "web_search_tool_result",
  "web_fetch_tool_result",
  "tool_reference",
  "container_upload",
]);

/** Claude Code versions whose session format was checked during the build. */
export const KNOWN_MAJOR = 2;

export interface FormatReport {
  known: boolean;
  reason: string;
  /** Claude Code version recorded in the file, if any. */
  version: string | null;
  records: number;
}

function checkRecord(o: Obj): string | null {
  for (const [key, ok] of ENVELOPE) {
    if (!(key in o) || !ok(o[key])) return `record field "${key}" missing or changed`;
  }
  const msg = o.message as Obj;
  if (msg.role !== o.type) return "message.role does not match the record type";
  const content = msg.content;
  if (typeof content === "string") return null;
  if (!Array.isArray(content)) return "message.content is neither text nor a block list";
  for (const b of content) {
    if (!isObj(b) || typeof b.type !== "string") return "a content block has no type";
    if (!KNOWN_BLOCKS.has(b.type)) return `unknown content block type "${b.type}"`;
  }
  return null;
}

export function majorOf(version: string | null): number | null {
  const m = version ? /^(\d+)\./.exec(version) : null;
  return m?.[1] ? Number(m[1]) : null;
}

/** Check a session file's text: is every conversation record in a shape BERUNDA understands? */
export function detectFormat(text: string): FormatReport {
  let version: string | null = null;
  let records = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      // Only a final partial line is acceptable (a write in progress).
      if (i === lines.length - 1) continue;
      return { known: false, reason: `line ${i + 1} is not JSON`, version, records };
    }
    if (!isObj(o)) return { known: false, reason: `line ${i + 1} is not a JSON object`, version, records };
    if (typeof o.type !== "string") return { known: false, reason: `line ${i + 1} has no record type`, version, records };
    if (o.type !== "user" && o.type !== "assistant") continue;
    const problem = checkRecord(o);
    if (problem) return { known: false, reason: `line ${i + 1}: ${problem}`, version, records };
    records++;
    if (typeof o.version === "string") version = o.version;
  }
  const major = majorOf(version);
  if (version !== null && major !== KNOWN_MAJOR) {
    return { known: false, reason: `written by Claude Code ${version}; native injection was built for ${KNOWN_MAJOR}.x`, version, records };
  }
  return { known: true, reason: records ? `${records} conversation records in a known format` : "empty session", version, records };
}

/** The newest session file Claude Code wrote anywhere, used to vet the format before the first switch. */
export function newestSessionSample(env = process.env): string | null {
  const root = path.join(claudeHome(env), "projects");
  let best: { file: string; mtime: number } | null = null;
  let dirs: string[];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs) {
    let files: string[];
    try {
      files = fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(root, d, f);
      try {
        const m = fs.statSync(full).mtimeMs;
        if (!best || m > best.mtime) best = { file: full, mtime: m };
      } catch {
        // vanished
      }
    }
  }
  return best?.file ?? null;
}

/** Read at most the last `max` bytes of a file (formats are checked on the recent records). */
export function readTail(file: string, max = 4 * 1024 * 1024): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - max);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString("utf8");
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

export interface Leaf {
  uuid: string | null;
  model: string | null;
  /** True when the conversation ends on a tool call with no result (an interrupted turn). */
  danglingToolUse: boolean;
}

/** The last record of the main conversation chain, which the next injected record continues. */
export function findLeaf(text: string): Leaf {
  let uuid: string | null = null;
  let model: string | null = null;
  const openTools = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(o) || (o.type !== "user" && o.type !== "assistant") || o.isSidechain === true) continue;
    if (typeof o.uuid === "string") uuid = o.uuid;
    const msg = isObj(o.message) ? o.message : {};
    if (o.type === "assistant" && typeof msg.model === "string" && msg.model !== "<synthetic>") model = msg.model;
    if (Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (!isObj(b)) continue;
        if (b.type === "tool_use" && typeof b.id === "string") openTools.add(b.id);
        if (b.type === "tool_result" && typeof b.tool_use_id === "string") openTools.delete(b.tool_use_id);
      }
    }
  }
  return { uuid, model, danglingToolUse: openTools.size > 0 };
}

export interface InjectOptions {
  file: string;
  sessionId: string;
  cwd: string;
  /** Claude Code version to record, matching what Claude itself writes. */
  version: string;
  messages: ChatMessage[];
  gitBranch?: string;
  now?: () => Date;
}

export interface InjectResult {
  leafUuid: string;
  /** File size after the write: import continues from here, so injected turns are never re-imported. */
  endOffset: number;
}

/**
 * Append messages to a Claude Code session as ordinary past turns: user
 * messages as the user's, assistant messages (including DeepSeek's replies)
 * as Claude's own. Refuses to touch a file in an unrecognized format.
 */
/** Extract joined text from a Claude message's content blocks. */
function contentText(msg: Obj): string {
  const c = msg.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((b) => (isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

export interface ReplaceRefusalOptions {
  file: string;
  answer: string;
  source: Head;
  now?: () => Date;
}

export interface ReplaceRefusalResult {
  leafUuid: string;
  endOffset: number;
}

/**
 * Replace the last assistant record in a Claude session with the fallback
 * answer, preserving its uuid, parentUuid and timestamp so the chain stays
 * intact and the next resume continues from it. Multi-fragment turns (several
 * records with the same message.id) collapse to one record. The original
 * refusal text is stashed in a metadata field.
 */
export function replaceRefusal(opts: ReplaceRefusalOptions): ReplaceRefusalResult {
  const text = fs.readFileSync(opts.file, "utf8");
  const lines = text.split("\n");

  type Parsed = { index: number; obj: Obj };
  const assistants: Parsed[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line?.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(o) || o.type !== "assistant" || o.isSidechain === true || o.isApiErrorMessage === true) continue;
    assistants.push({ index: i, obj: o });
  }

  if (assistants.length === 0) {
    throw new BerundaError("claude-session", "No assistant record to replace in the session file", "claude.fallback_replace");
  }

  const last = assistants[assistants.length - 1];
  if (!last) {
    throw new BerundaError("claude-session", "No assistant record to replace in the session file", "claude.fallback_replace");
  }

  // Idempotency: the record was already replaced.
  if (FALLBACK_MARKER in last.obj) {
    return { leafUuid: typeof last.obj.uuid === "string" ? last.obj.uuid : "", endOffset: Buffer.byteLength(text) };
  }

  // Collect all fragment records of this turn (same message.id).
  const lastMsg = isObj(last.obj.message) ? last.obj.message : {};
  const msgId = typeof lastMsg.id === "string" ? lastMsg.id : null;
  let firstOfTurn = assistants.length - 1;
  if (msgId) {
    while (firstOfTurn > 0) {
      const prev = assistants[firstOfTurn - 1];
      if (!prev) break;
      const prevMsg = isObj(prev.obj.message) ? prev.obj.message : {};
      if (typeof prevMsg.id !== "string" || prevMsg.id !== msgId) break;
      const cur = assistants[firstOfTurn];
      if (!cur || prev.index !== cur.index - 1) break;
      firstOfTurn--;
    }
  }

  // Stash the full original text from all fragments.
  const originalText = assistants
    .slice(firstOfTurn)
    .map((a) => contentText(isObj(a.obj.message) ? a.obj.message : {}))
    .filter(Boolean)
    .join("\n\n");

  const anchor = assistants[firstOfTurn];
  if (!anchor) {
    throw new BerundaError("claude-session", "No assistant record to replace in the session file", "claude.fallback_replace");
  }
  const anchorMsg = isObj(anchor.obj.message) ? anchor.obj.message : {};

  const replacement: Obj = {
    ...anchor.obj,
    message: {
      ...anchorMsg,
      content: [{ type: "text", text: opts.answer }],
      stop_reason: "end_turn",
      stop_sequence: null,
    },
    [FALLBACK_MARKER]: { source: opts.source, original_text: originalText, injected_at: (opts.now?.() ?? new Date()).toISOString() } satisfies FallbackMeta,
  };

  // Replace the anchor line and drop any extra fragment lines.
  const removeSet = new Set(assistants.slice(firstOfTurn).map((a) => a.index));
  const newLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (removeSet.has(i)) {
      if (i === anchor.index) newLines.push(JSON.stringify(replacement));
    } else {
      const line = lines[i];
      if (line !== undefined) newLines.push(line);
    }
  }

  const newText = newLines.join("\n");
  try {
    fs.writeFileSync(opts.file, newText, { mode: 0o600 });
  } catch (err) {
    throw new BerundaError("claude-session", `Cannot write Claude's session file ${opts.file}: ${errorMessage(err)}`, "claude.fallback_replace");
  }
  return { leafUuid: typeof anchor.obj.uuid === "string" ? anchor.obj.uuid : "", endOffset: Buffer.byteLength(newText) };
}

/** True when a record carries the fallback injection marker. */
export function isFallbackInjected(text: string): boolean {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line?.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(o) || o.type !== "assistant" || o.isSidechain === true) continue;
    return FALLBACK_MARKER in o;
  }
  return false;
}

export function injectMessages(opts: InjectOptions): InjectResult {
  const exists = fs.existsSync(opts.file);
  const text = exists ? fs.readFileSync(opts.file, "utf8") : "";
  if (exists) {
    const report = detectFormat(text);
    if (!report.known) {
      throw new BerundaError("claude-session", `Claude's session file format is not recognized (${report.reason})`, "claude.injection", 'BERUNDA falls back to message handoff; set claude.injection = "message" to make that permanent.');
    }
  }
  const leaf = findLeaf(text);
  if (leaf.danglingToolUse) {
    throw new BerundaError("claude-session", "Claude's last turn ended in the middle of a tool call", "claude.injection", "BERUNDA falls back to message handoff for this switch.");
  }
  const now = opts.now ?? (() => new Date());
  let parent = leaf.uuid;
  const lines: string[] = [];
  for (const m of opts.messages) {
    const uuid = crypto.randomUUID();
    const base = {
      parentUuid: parent,
      isSidechain: false,
      userType: "external",
      entrypoint: "cli",
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      version: opts.version,
      ...(opts.gitBranch ? { gitBranch: opts.gitBranch } : {}),
    };
    const ts = now().toISOString();
    const record =
      m.role === "user"
        ? { ...base, type: "user", message: { role: "user", content: m.text }, uuid, timestamp: ts }
        : {
            ...base,
            type: "assistant",
            message: {
              id: `msg_berunda_${crypto.randomBytes(12).toString("hex")}`,
              type: "message",
              role: "assistant",
              model: leaf.model ?? "<synthetic>",
              content: [{ type: "text", text: m.text }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
            },
            uuid,
            timestamp: ts,
          };
    lines.push(JSON.stringify(record));
    parent = uuid;
  }
  if (lines.length === 0) {
    return { leafUuid: leaf.uuid ?? "", endOffset: exists ? Buffer.byteLength(text) : 0 };
  }
  try {
    fs.mkdirSync(path.dirname(opts.file), { recursive: true });
    const prefix = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(opts.file, prefix + lines.join("\n") + "\n", { mode: 0o600 });
  } catch (err) {
    throw new BerundaError("claude-session", `Cannot write Claude's session file ${opts.file}: ${errorMessage(err)}`, "claude.injection");
  }
  return { leafUuid: parent ?? "", endOffset: fs.statSync(opts.file).size };
}
