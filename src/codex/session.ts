import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isObj } from "../claude/session.js";

/**
 * Codex keeps each conversation as a "rollout": JSON lines in
 * ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl. The first record is
 * `session_meta` (id, cwd, cli_version); a resumed session appends to the same
 * file. BERUNDA only reads these files. Codex 0.180 also keeps thread history
 * in SQLite, so writing past turns into a rollout is not attempted: history
 * reaches Codex as a message (see DECISIONS.md).
 */

export function codexHome(env = process.env): string {
  return env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
}

export function sessionsRoot(env = process.env): string {
  return path.join(codexHome(env), "sessions");
}

export interface RolloutMeta {
  id: string;
  cwd: string;
  cliVersion: string;
  source: string;
  originator: string;
}

/** The session_meta record at the top of a rollout file. */
export function readMeta(file: string): RolloutMeta | null {
  let first: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      // session_meta carries Codex's base instructions: about 20 kB in 0.180.
      const buf = Buffer.alloc(2 * 1024 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, n).toString("utf8");
      first = text.slice(0, text.indexOf("\n") === -1 ? undefined : text.indexOf("\n"));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  try {
    const o: unknown = JSON.parse(first);
    if (!isObj(o) || o.type !== "session_meta" || !isObj(o.payload)) return null;
    const p = o.payload;
    const id = typeof p.id === "string" ? p.id : typeof p.session_id === "string" ? p.session_id : "";
    if (!id) return null;
    return {
      id,
      cwd: typeof p.cwd === "string" ? p.cwd : "",
      cliVersion: typeof p.cli_version === "string" ? p.cli_version : "",
      source: typeof p.source === "string" ? p.source : "",
      originator: typeof p.originator === "string" ? p.originator : "",
    };
  } catch {
    return null;
  }
}

function subdirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** Day folders, newest first. */
function dayDirs(env = process.env): string[] {
  const root = sessionsRoot(env);
  const out: string[] = [];
  for (const y of subdirs(root)) for (const m of subdirs(path.join(root, y))) for (const d of subdirs(path.join(root, y, m))) out.push(path.join(root, y, m, d));
  return out;
}

function rollouts(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.startsWith("rollout-") && f.endsWith(".jsonl"))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** Find a session's rollout file by id. */
export function findRollout(id: string, env = process.env): string | null {
  const suffix = `-${id}.jsonl`;
  for (const d of dayDirs(env)) {
    const hit = rollouts(d).find((f) => f.endsWith(suffix));
    if (hit) return hit;
  }
  return null;
}

function samePath(a: string, b: string): boolean {
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const x = real(a);
  const y = real(b);
  return process.platform === "win32" || process.platform === "darwin" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * The rollout an interactive Codex run started in `cwd` after `sinceMs`
 * (Codex picks its own session id, so BERUNDA finds it afterwards).
 */
export function findNewRollout(cwd: string, sinceMs: number, env = process.env): { file: string; meta: RolloutMeta } | null {
  const found: { file: string; meta: RolloutMeta; mtime: number }[] = [];
  // A session started near midnight may sit in the previous day's folder.
  for (const d of dayDirs(env).slice(0, 3)) {
    for (const f of rollouts(d)) {
      let st: fs.Stats;
      try {
        st = fs.statSync(f);
      } catch {
        continue;
      }
      if (st.mtimeMs < sinceMs - 2000) continue;
      const meta = readMeta(f);
      // Only sessions of the terminal UI: not `codex exec`, not the Codex desktop app working in the same folder.
      if (!meta || meta.source === "exec" || /desktop|exec/i.test(meta.originator) || !samePath(meta.cwd, cwd)) continue;
      found.push({ file: f, meta, mtime: st.mtimeMs });
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  const best = found[0];
  return best ? { file: best.file, meta: best.meta } : null;
}
