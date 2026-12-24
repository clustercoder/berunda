import { isObj, type Obj } from "../claude/session.js";
import { SessionWatcher, type BlockKind } from "../claude/refusal.js";

/** Text Codex itself adds to the user side (environment and instruction blocks). */
function isPlumbing(text: string): boolean {
  return /^<(environment_context|user_instructions|permissions|collaboration_mode|turn_aborted|user_shell_command|skill)\b/.test(text.trimStart());
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isObj(b) && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Classify one of Codex's own error events. Wording inferred from Codex CLI's
 * messages ("You've hit your usage limit…", "…flagged as potentially violating
 * our usage policy…"); no live sample of either existed when this was written.
 */
export function codexErrorKind(message: string): BlockKind | null {
  const m = message.toLowerCase();
  if (/usage polic|flagged|violat(?:e|es|ing)|safety (?:system|check)|cyber/.test(m)) return "refusal";
  if (/usage limit|rate limit|hit your|quota|too many requests|\b429\b|limit reached|try again (?:at|in)/.test(m)) return "limit";
  return null;
}

const TOOL_ITEMS = new Set(["CommandExecution", "FileChange", "WebSearch", "McpToolCall", "ImageGeneration", "CollabToolCall"]);

/**
 * Follows a Codex rollout file (Codex CLI 0.180 format, see codex/import.ts)
 * while Codex runs. A turn starts with a UserMessage item and is finished at
 * `task_complete`; any tool item means Codex did real work, never a refusal.
 */
export class CodexWatcher extends SessionWatcher {
  protected record(o: Obj, now: number): void {
    if (o.type !== "event_msg" || !isObj(o.payload)) return;
    const p = o.payload;
    if (p.type === "item_completed" && isObj(p.item)) {
      const item = p.item;
      if (item.type === "UserMessage") {
        const text = textOf(item.content);
        if (text.trim() && !isPlumbing(text)) this.begin(text, now);
        return;
      }
      const cur = this.cur;
      if (!cur) return;
      cur.lastAt = now;
      if (item.type === "AgentMessage") {
        const text = textOf(item.content);
        if (text.trim()) cur.text.push(text);
      } else if (typeof item.type === "string" && TOOL_ITEMS.has(item.type)) {
        cur.tools = true;
      }
      return;
    }
    const cur = this.cur;
    if (!cur) return;
    if (p.type === "task_complete") {
      cur.stop = "end_turn";
      cur.lastAt = now;
    } else if (p.type === "error" || p.type === "stream_error") {
      const message = typeof p.message === "string" ? p.message : "";
      const kind = codexErrorKind(message);
      if (kind) {
        cur.api = kind;
        cur.apiText = message;
      }
    }
  }
}
