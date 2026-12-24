import fs from "node:fs";
import path from "node:path";
import { BerundaError, errorMessage } from "./errors.js";
import type { ChatHead, Head } from "./transcript.js";

export interface State {
  version: 1;
  active_head: Head;
  deepseek_chat_url: string | null;
  claude_session_id: string | null;
  /** Byte offset already imported from the Claude session file. */
  claude_read_offset: number;
  /** uuid of the last record in the Claude session (parentUuid for the next injected one). */
  claude_leaf_uuid: string | null;
  /** Injection mode used for the current Claude session. */
  claude_mode: "native" | "message" | null;
  codex_session_id: string | null;
  /** The Codex rollout file of the current session, once found. */
  codex_file: string | null;
  /** Byte offset already imported from the Codex rollout file. */
  codex_read_offset: number;
  /** Move the conversation on its own when Claude or Codex declines or hits its usage limit. */
  auto_fallback: boolean;
  /** Where an automatic move goes. */
  fallback_target: ChatHead;
  /** The head typed messages go to. */
  chat_head: ChatHead;
  /** Ollama model chosen with /ollama; null = ollama.model from the config. */
  ollama_model: string | null;
  /** Share the project's files with DeepSeek and Ollama. */
  workspace_share: boolean;
  /** Hash of the project snapshot last sent to DeepSeek, and the chat it went to. */
  workspace_sent: { hash: string; chat: string | null } | null;
  think: boolean;
  search: boolean;
  /** Daily message counter for the soft limit. */
  daily: { date: string; count: number };
}

export interface StateDefaults {
  autoFallback?: boolean;
  fallbackTarget?: ChatHead;
  workspaceShare?: boolean;
}

export function defaultState(think: boolean, search: boolean, d: StateDefaults = {}): State {
  return {
    version: 1,
    active_head: "deepseek",
    deepseek_chat_url: null,
    claude_session_id: null,
    claude_read_offset: 0,
    claude_leaf_uuid: null,
    claude_mode: null,
    codex_session_id: null,
    codex_file: null,
    codex_read_offset: 0,
    auto_fallback: d.autoFallback ?? true,
    fallback_target: d.fallbackTarget ?? "deepseek",
    chat_head: "deepseek",
    ollama_model: null,
    workspace_share: d.workspaceShare ?? true,
    workspace_sent: null,
    think,
    search,
    daily: { date: "", count: 0 },
  };
}

export function readState(file: string, fallback: State): State {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new BerundaError("state", `Cannot read ${file}: ${errorMessage(err)}`, "(file permissions on .berunda/)");
  }
  try {
    const parsed = JSON.parse(raw) as Partial<State>;
    return { ...fallback, ...parsed, daily: { ...fallback.daily, ...(parsed.daily ?? {}) } };
  } catch (err) {
    throw new BerundaError("state", `${file} is not valid JSON: ${errorMessage(err)}`, "(delete .berunda/state.json to reset)");
  }
}

/** Write via a temp file and rename, so a crash never leaves half a state file. */
export function writeState(file: string, state: State): void {
  const tmp = path.join(path.dirname(file), `.state.${process.pid}.tmp`);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    throw new BerundaError("state", `Cannot write ${file}: ${errorMessage(err)}`, "(file permissions on .berunda/)");
  }
}
