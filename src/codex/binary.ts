import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "cross-spawn";
import { BerundaError } from "../core/errors.js";
import { currentPlatform, type Platform } from "../core/paths.js";

/** Subcommands BERUNDA relies on; `berunda doctor` checks each is still offered. */
export const REQUIRED_SUBCOMMANDS = ["resume", "exec"] as const;

export function codexCandidates(platform: Platform = currentPlatform(), env = process.env, home = os.homedir()): string[] {
  const names = platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
  const sep = platform === "win32" ? ";" : ":";
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const dirs = (env.PATH ?? env.Path ?? "").split(sep).filter(Boolean);
  const extra =
    platform === "win32"
      ? [join(home, ".local", "bin"), join(env.APPDATA ?? join(home, "AppData", "Roaming"), "npm")]
      : [join(home, ".local", "bin"), join(home, ".codex", "bin"), "/usr/local/bin", "/opt/homebrew/bin"];
  const out: string[] = [];
  for (const d of [...dirs, ...extra]) for (const n of names) out.push(join(d, n));
  return [...new Set(out)];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function findCodex(configured: string, exists: (p: string) => boolean = isFile): string {
  if (configured !== "auto") {
    if (!exists(configured)) throw new BerundaError("codex-binary", `Codex not found at ${configured}`, "codex.binary");
    return configured;
  }
  for (const c of codexCandidates()) if (exists(c)) return c;
  throw new BerundaError("codex-binary", "Could not find the codex command (OpenAI Codex CLI)", "codex.binary", "Install Codex and sign in, or set codex.binary to its path in berunda.toml.");
}

/** Like findCodex, but null instead of an error. */
export function locateCodex(configured: string): string | null {
  try {
    return findCodex(configured);
  } catch {
    return null;
  }
}

function run(bin: string, args: string[], timeout = 30000): { code: number; stdout: string; stderr: string } {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout, windowsHide: true, input: "" });
  return { code: r.status ?? -1, stdout: typeof r.stdout === "string" ? r.stdout : "", stderr: typeof r.stderr === "string" ? r.stderr : "" };
}

export function codexVersion(bin: string): string {
  const r = run(bin, ["--version"]);
  const m = /(\d+\.\d+\.\d+)/.exec(r.stdout);
  if (r.code !== 0 || !m?.[1]) throw new BerundaError("codex-binary", `\`${bin} --version\` failed: ${r.stderr.trim() || r.stdout.trim()}`, "codex.binary");
  return m[1];
}

export function missingSubcommands(bin: string): string[] {
  const help = run(bin, ["--help"]).stdout;
  return REQUIRED_SUBCOMMANDS.filter((c) => !new RegExp(String.raw`^\s+${c}\b`, "m").test(help));
}

/**
 * Ask Codex itself whether it is signed in. BERUNDA never opens Codex's
 * credentials (auth.json); only the official binary does.
 */
export function codexSignedIn(bin: string): { loggedIn: boolean; method: string } {
  const r = run(bin, ["login", "status"]);
  const text = `${r.stdout}\n${r.stderr}`.trim();
  const loggedIn = r.code === 0 && /logged in/i.test(text) && !/not logged in/i.test(text);
  const m = /logged in using (.+)/i.exec(text);
  return { loggedIn, method: m?.[1]?.trim() ?? (loggedIn ? "signed in" : "not signed in") };
}

/** One-shot non-interactive run, only for `berunda doctor --live`. */
export function codexExecOnce(bin: string, cwd: string, prompt: string): { code: number; stdout: string; stderr: string } {
  const r = spawnSync(bin, ["exec", "--skip-git-repo-check", "-s", "read-only", prompt], { cwd, encoding: "utf8", timeout: 180000, windowsHide: true, input: "" });
  return { code: r.status ?? -1, stdout: typeof r.stdout === "string" ? r.stdout : "", stderr: typeof r.stderr === "string" ? r.stderr : "" };
}
