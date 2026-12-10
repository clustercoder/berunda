import crypto from "node:crypto";
import fs from "node:fs";
import type { Config } from "../core/config.js";
import { errorMessage } from "../core/errors.js";
import type { DoctorCheck } from "../deepseek/protocol.js";
import { ui } from "../ui/term.js";
import { claudeSignedIn, claudeVersion, findClaude, missingFlags } from "./binary.js";
import { lastAssistantText, runClaude } from "./head.js";
import { detectFormat, KNOWN_MAJOR, majorOf, newestSessionSample, readTail, sessionPath } from "./session.js";

/** Claude Code checks for `berunda doctor`, in order; the caller stops at the first failure. */
export async function claudeDoctor(cfg: Config, cwd: string, live: boolean): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  let bin: string;
  let version: string;
  try {
    bin = findClaude(cfg.claude.binary);
    version = claudeVersion(bin);
  } catch (err) {
    return [{ name: "Claude Code", ok: false, detail: errorMessage(err), configKey: "claude.binary" }];
  }
  const auth = claudeSignedIn(bin);
  if (!auth.loggedIn) {
    return [{ name: "Claude Code", ok: false, detail: `${bin} ${version} is not signed in; run \`claude\` and log in`, configKey: "claude.binary" }];
  }
  checks.push({ name: "Claude Code", ok: true, detail: `${bin} ${version}, signed in (${auth.method})` });
  const missing = missingFlags(bin);
  if (missing.length) {
    checks.push({ name: "Claude CLI flags", ok: false, detail: `this Claude Code no longer offers ${missing.join(", ")}`, configKey: "claude.injection" });
    return checks;
  }
  checks.push({ name: "Claude CLI flags", ok: true, detail: "--session-id, --resume and --fork-session available" });
  if (cfg.claude.injection === "message") {
    checks.push({ name: "Session format", ok: true, detail: 'message handoff (claude.injection = "message")' });
  } else if (majorOf(version) !== KNOWN_MAJOR) {
    checks.push({ name: "Session format", ok: false, detail: `Claude Code ${version} is newer than the format BERUNDA knows (${KNOWN_MAJOR}.x); message handoff will be used`, configKey: "claude.injection" });
    return checks;
  } else {
    const sample = newestSessionSample();
    const report = sample ? detectFormat(readTail(sample)) : null;
    if (report && !report.known) {
      checks.push({ name: "Session format", ok: false, detail: `not recognized (${report.reason}); message handoff will be used`, configKey: "claude.injection" });
      return checks;
    }
    checks.push({ name: "Session format", ok: true, detail: `known format${report?.version ? ` (Claude Code ${report.version})` : ""}: native injection available` });
  }
  if (live) {
    const id = crypto.randomUUID();
    process.stdout.write(ui.warn("  Claude live test: Claude Code opens with a one-line test prompt. When it has replied, type /exit to continue.\n"));
    try {
      await runClaude(bin, ["--session-id", id, "This is a connection test. Reply with only the word: pong"], cwd);
      const file = sessionPath(cwd, id);
      const reply = fs.existsSync(file) ? lastAssistantText(fs.readFileSync(file, "utf8")) : "";
      checks.push({ name: "Claude live", ok: /pong/i.test(reply), detail: reply ? `reply: "${reply.slice(0, 60)}"` : "no reply recorded", configKey: "claude.binary" });
    } catch (err) {
      checks.push({ name: "Claude live", ok: false, detail: errorMessage(err), configKey: "claude.binary" });
    }
  }
  return checks;
}
