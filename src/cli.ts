#!/usr/bin/env node
import { loadConfig } from "./core/config.js";
import { formatError } from "./core/errors.js";
import { DaemonClient, ensureDaemon, stopDaemon } from "./deepseek/client.js";
import type { DaemonEvent } from "./deepseek/protocol.js";
import { runDoctor } from "./doctor.js";
import { banner } from "./ui/banner.js";
import { err, out, ui } from "./ui/term.js";
import { PALETTE, fg, t } from "./ui/theme.js";
import { VERSION } from "./version.js";

const COMMANDS: [string, string][] = [
  ["berunda", "Start or resume the session for this folder"],
  ["berunda login", "Open Chrome to sign in to DeepSeek"],
  ["berunda doctor [--live]", "Check every component and report what's broken"],
  ["berunda new", "Start a fresh session in this folder"],
  ["berunda export [file]", "Write the full transcript as Markdown"],
  ["berunda stop", "Stop the background daemon and its Chrome window"],
];

function help(): string {
  if (!process.stdout.isTTY) {
    return `berunda ${VERSION}: one chat, four heads (DeepSeek, Claude Code, Codex and a local model through Ollama)\n\nUsage:\n${COMMANDS.map(([c, d]) => `  ${c.padEnd(24)}${d}`).join("\n")}\n`;
  }
  const lines = [
    ...banner(VERSION),
    `  ${t.gold("Usage")}`,
    ...COMMANDS.map(([c, d]) => `    ${fg(PALETTE.deepseek)(c.padEnd(26))}${d}`),
    "",
    `  ${t.gold("In the chat")}  ${fg(PALETTE.claude)("/claude")}  ${fg(PALETTE.codex)("/codex")}  ${fg(PALETTE.ollama)("/ollama")}  ${fg(PALETTE.gold)("/settings")}  ${fg(PALETTE.deepseek)("/status")}  ${fg(PALETTE.deepseek)("/help")}`,
    "",
  ];
  return lines.join("\n");
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "__daemon") {
    const { daemonMain } = await import("./daemon-main.js");
    await daemonMain();
    return -1; // keep running
  }
  if (cmd === "--version" || cmd === "-v") {
    out(VERSION);
    return 0;
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    out(help());
    return 0;
  }
  const cwd = process.cwd();
  const { config } = loadConfig(cwd);
  switch (cmd) {
    case "login": {
      const client = DaemonClient.fromConfig(config, await ensureDaemon());
      out("Opening DeepSeek in the BERUNDA Chrome window…");
      const res = await client.request<{ signedIn: boolean }>({ op: "login" }, (e: DaemonEvent) => {
        if (e.type === "blocked") out(ui.warn(e.reason));
      });
      out(res.signedIn ? ui.ok("Signed in to DeepSeek. The profile keeps you signed in.") : ui.bad("Not signed in."));
      return res.signedIn ? 0 : 1;
    }
    case "doctor": {
      const live = rest.includes("--live");
      out(`berunda doctor${live ? " --live" : ""}`);
      const { claudeDoctor } = await import("./claude/doctor.js");
      const { codexDoctor } = await import("./codex/doctor.js");
      const { ollamaDoctor } = await import("./ollama/doctor.js");
      const ok = await runDoctor(config, cwd, live, { claude: (l) => claudeDoctor(config, cwd, l), codex: (l) => codexDoctor(config, cwd, l), ollama: (l) => ollamaDoctor(config, l) }, out);
      out(ok ? ui.ok("All checks passed.") : ui.bad("Doctor stopped at the first failure above."));
      return ok ? 0 : 1;
    }
    case "stop": {
      const stopped = await stopDaemon(config);
      out(stopped ? "Daemon stopped." : "Daemon was not running.");
      return 0;
    }
    default: {
      const { runApp } = await import("./app.js");
      return runApp(config, cwd, cmd, rest);
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (e: unknown) => {
    err(formatError(e));
    process.exitCode = 1;
  },
);
