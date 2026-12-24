import type { Config } from "../core/config.js";
import { errorMessage } from "../core/errors.js";
import type { DoctorCheck } from "../deepseek/protocol.js";
import { codexExecOnce, codexSignedIn, codexVersion, findCodex, missingSubcommands } from "./binary.js";
import { sessionsRoot } from "./session.js";
import fs from "node:fs";

/** Codex checks for `berunda doctor`, in order; the caller stops at the first failure. */
export function codexDoctor(cfg: Config, cwd: string, live: boolean): DoctorCheck[] {
  let bin: string;
  let version: string;
  try {
    bin = findCodex(cfg.codex.binary);
    version = codexVersion(bin);
  } catch (err) {
    return [{ name: "Codex", ok: false, detail: errorMessage(err), configKey: "codex.binary" }];
  }
  const auth = codexSignedIn(bin);
  if (!auth.loggedIn) return [{ name: "Codex", ok: false, detail: `${bin} ${version} is not signed in; run \`codex login\``, configKey: "codex.binary" }];
  const checks: DoctorCheck[] = [{ name: "Codex", ok: true, detail: `${bin} ${version}, signed in (${auth.method})` }];
  const missing = missingSubcommands(bin);
  if (missing.length) {
    checks.push({ name: "Codex CLI", ok: false, detail: `this Codex no longer offers \`codex ${missing.join("`, `codex ")}\``, configKey: "codex.binary" });
    return checks;
  }
  const root = sessionsRoot();
  checks.push({ name: "Codex sessions", ok: true, detail: fs.existsSync(root) ? `${root} (read back after each switch)` : `${root} (created on first run)` });
  if (live) {
    const r = codexExecOnce(bin, cwd, "This is a connection test. Reply with only the word: pong");
    const ok = r.code === 0 && /pong/i.test(r.stdout);
    const last = r.stdout.trim().split("\n").at(-1) ?? "";
    checks.push({ name: "Codex live", ok, detail: ok ? `reply: "${last.slice(0, 60)}"` : `codex exec exited ${r.code}: ${(r.stderr.trim().split("\n").at(-1) ?? "").slice(0, 120)}`, configKey: "codex.binary" });
  }
  return checks;
}
