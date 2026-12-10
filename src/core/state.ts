import fs from "node:fs";
import path from "node:path";
import { BerundaError, errorMessage } from "./errors.js";
import type { Head } from "./transcript.js";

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
  think: boolean;
  search: boolean;
  /** Daily message counter for the soft limit. */
  daily: { date: string; count: number };
}

export function defaultState(think: boolean, search: boolean): State {
  return {
    version: 1,
    active_head: "deepseek",
    deepseek_chat_url: null,
    claude_session_id: null,
    claude_read_offset: 0,
    claude_leaf_uuid: null,
    claude_mode: null,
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
