import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "cross-spawn";
import { BerundaError } from "../core/errors.js";
import { currentPlatform, type Platform } from "../core/paths.js";

/** Flags BERUNDA relies on; `berunda doctor` checks each is still offered. */
export const REQUIRED_FLAGS = ["--session-id", "--resume", "--fork-session"] as const;

export function claudeCandidates(platform: Platform = currentPlatform(), env = process.env, home = os.homedir()): string[] {
  const names = platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
  const sep = platform === "win32" ? ";" : ":";
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const dirs = (env.PATH ?? env.Path ?? "").split(sep).filter(Boolean);
  const extra =
    platform === "win32"
      ? [join(home, ".local", "bin"), join(env.APPDATA ?? join(home, "AppData", "Roaming"), "npm")]
      : [join(home, ".local", "bin"), join(home, ".claude", "local"), "/usr/local/bin", "/opt/homebrew/bin"];
  const out: string[] = [];
  for (const d of [...dirs, ...extra]) for (const n of names) out.push(join(d, n));
  return [...new Set(out)];
}

export function findClaude(configured: string, exists: (p: string) => boolean = isFile): string {
  if (configured !== "auto") {
    if (!exists(configured)) throw new BerundaError("claude-binary", `Claude Code not found at ${configured}`, "claude.binary");
    return configured;
  }
  for (const c of claudeCandidates()) if (exists(c)) return c;
  throw new BerundaError(
    "claude-binary",
    "Could not find the claude command (Claude Code)",
    "claude.binary",
    "Install Claude Code and sign in, or set claude.binary to its path in berunda.toml.",
  );
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function run(bin: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 30000, windowsHide: true });
  return { code: r.status ?? -1, stdout: typeof r.stdout === "string" ? r.stdout : "", stderr: typeof r.stderr === "string" ? r.stderr : "" };
}

export function claudeVersion(bin: string): string {
  const r = run(bin, ["--version"]);
  const m = /(\d+\.\d+\.\d+)/.exec(r.stdout);
  if (r.code !== 0 || !m?.[1]) throw new BerundaError("claude-binary", `\`${bin} --version\` failed: ${r.stderr.trim() || r.stdout.trim()}`, "claude.binary");
  return m[1];
}

export function missingFlags(bin: string): string[] {
  const help = run(bin, ["--help"]).stdout;
  return REQUIRED_FLAGS.filter((f) => !help.includes(f));
}

/**
 * Ask Claude Code itself whether it is signed in. BERUNDA never looks at
 * Claude's credentials; only the official binary does.
 */
export function claudeSignedIn(bin: string): { loggedIn: boolean; method: string } {
  const r = run(bin, ["auth", "status", "--json"]);
  try {
    const j = JSON.parse(r.stdout) as { loggedIn?: unknown; authMethod?: unknown };
    return { loggedIn: j.loggedIn === true, method: typeof j.authMethod === "string" ? j.authMethod : "unknown" };
  } catch {
    return { loggedIn: false, method: "unknown" };
  }
}
