import fs from "node:fs";
import path from "node:path";
import type { Config } from "./core/config.js";
import { errorMessage } from "./core/errors.js";
import { ensureProject, isGitignored } from "./core/project.js";
import { DaemonClient, ensureDaemon } from "./deepseek/client.js";
import type { DoctorCheck, SendResultWire } from "./deepseek/protocol.js";
import { ui } from "./ui/term.js";

export interface DoctorHooks {
  /** Claude Code checks, supplied by the Claude head. */
  claude?: (live: boolean) => Promise<DoctorCheck[]>;
  /** Codex checks. Codex is optional: a missing Codex is reported but doesn't stop the doctor. */
  codex?: (live: boolean) => DoctorCheck[];
  /** Ollama checks. Optional too: not running is reported and the doctor carries on. */
  ollama?: (live: boolean) => Promise<{ optional: boolean; checks: DoctorCheck[] }>;
}

export function formatCheck(c: DoctorCheck): string {
  const mark = c.ok ? ui.ok("✓") : ui.bad("✗");
  const lines = [`  ${mark} ${c.name.padEnd(18)} ${c.detail}`];
  if (!c.ok && c.configKey) lines.push(`      config key: ${c.configKey}`);
  return lines.join("\n");
}

function projectCheck(cwd: string): DoctorCheck {
  try {
    const p = ensureProject(cwd);
    const probe = path.join(p.dir, `.doctor-${process.pid}`);
    fs.writeFileSync(probe, "ok");
    fs.rmSync(probe);
    if (!isGitignored(cwd)) return { name: "Project", ok: false, detail: ".berunda/ is not in .gitignore", configKey: "(add .berunda/ to .gitignore)" };
    return { name: "Project", ok: true, detail: `${p.dir} writable and git-ignored` };
  } catch (err) {
    return { name: "Project", ok: false, detail: errorMessage(err), configKey: "(file permissions in the project folder)" };
  }
}

/**
 * Check every component in order and stop at the first failure. With `live`,
 * also send one short test prompt to each head.
 */
export async function runDoctor(cfg: Config, cwd: string, live: boolean, hooks: DoctorHooks, print: (s: string) => void): Promise<boolean> {
  const report = (c: DoctorCheck): boolean => {
    print(formatCheck(c));
    return c.ok;
  };
  let client: DaemonClient;
  try {
    client = DaemonClient.fromConfig(cfg, await ensureDaemon());
  } catch (err) {
    return report({ name: "Daemon", ok: false, detail: errorMessage(err), configKey: "(daemon.log in the BERUNDA data folder)" });
  }
  let checks: DoctorCheck[];
  try {
    checks = await client.request<DoctorCheck[]>({ op: "doctor", chatUrl: null });
  } catch (err) {
    return report({ name: "Chrome", ok: false, detail: errorMessage(err), configKey: "chrome.path" });
  }
  for (const c of checks) if (!report(c)) return false;
  if (checks.length < 6) return false;
  if (live) {
    try {
      const res = await client.request<SendResultWire>({
        op: "send",
        text: "This is a connection test. Reply with only the word: pong",
        chatUrl: null,
        toggles: { think: false, search: false, thinkDirty: true, searchDirty: true },
      });
      const ok = /pong/i.test(res.answer);
      if (!report({ name: "DeepSeek live", ok, detail: `reply via ${res.source}: "${res.answer.slice(0, 60)}"`, configKey: "deepseek.selectors.reply" })) return false;
      // Leave the test thread; the next session message reopens its own chat.
      await client.request({ op: "newChat" });
    } catch (err) {
      return report({ name: "DeepSeek live", ok: false, detail: errorMessage(err), configKey: "deepseek.selectors" });
    }
  }
  if (hooks.claude) {
    for (const c of await hooks.claude(live)) if (!report(c)) return false;
  }
  if (hooks.codex) {
    const checks = hooks.codex(live);
    const missing = checks.length === 1 && checks[0]?.name === "Codex" && !checks[0].ok && /not found|Could not find/i.test(checks[0].detail);
    if (missing) print(formatCheck({ name: "Codex", ok: true, detail: "not installed (optional; /codex needs it)" }));
    else for (const c of checks) if (!report(c)) return false;
  }
  if (hooks.ollama) {
    const r = await hooks.ollama(live);
    for (const c of r.checks) if (r.optional) print(formatCheck(c));
    else if (!report(c)) return false;
  }
  return report(projectCheck(cwd));
}
