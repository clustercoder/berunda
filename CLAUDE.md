# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository. `AGENTS.md` holds the same guidance for Codex and other coding agents: when you change one, change the other to match.

## What this is

BERUNDA is a Node/TypeScript CLI that keeps one long-running chat moving between four "heads": **DeepSeek** (the real chat.deepseek.com page, driven in the user's own Chrome via Playwright over CDP), **Claude** (the official `claude` binary, launched interactively), **Codex** (the official `codex` binary, launched interactively) and **Ollama** (a local model over Ollama's HTTP API). A shared transcript in the project's `.berunda/` folder is the "body". DeepSeek and Ollama are "chat heads" at BERUNDA's own prompt (`state.chat_head`; DeepSeek by default). `/claude` and `/codex` hand the terminal over, and exiting returns to the chat head you came from.

`BERUNDA_SPEC.md` (local, untracked) is the source of truth for behaviour. `DECISIONS.md` records every choice where the spec left room: live DeepSeek page selectors and stream format, the Claude session-file format, and dependency justifications. Read the relevant section before changing a head or the handoff engine, and append new decisions there.

## Commands

```sh
npm ci                 # .npmrc: ignore-scripts=true, save-exact=true
npm run build          # tsc -p tsconfig.build.json -> dist/
npm run typecheck
npm run lint           # eslint, strictTypeChecked
npm test               # all vitest tests (unit + mock e2e)
npm run test:e2e       # test/e2e only
npm run check          # typecheck + lint + test (what CI gates on)
npm run build:binary   # optional Bun single-file build (needs Bun 1.4)

npx vitest run test/unit/handoff.test.ts      # one file
npx vitest run -t "name of test"              # one test by name
```

- E2E tests need **Google Chrome installed** but no accounts. They drive a local mock DeepSeek page (`test/mock/`) and a stand-in `claude` (`test/fake-claude/`) that writes real-format session files.
- Chrome runs headless in tests by default. Set `BERUNDA_TEST_HEADED=1` to watch it. On Linux CI, `BERUNDA_CHROME_NO_SANDBOX=1` is set.
- `test/e2e/cli.test.ts` builds `dist/` itself. Set `BERUNDA_TEST_BIN=<path>` to run it against an installed `berunda` or a single-file binary instead.
- Isolation env vars used by tests: `BERUNDA_CONFIG_DIR`, `BERUNDA_DATA_DIR`, `BERUNDA_SOCKET`, plus `CLAUDE_CONFIG_DIR` and `CODEX_HOME` for the stand-ins (and `ollama.host` pointed at the mock). The stand-ins act out a scenario from `FAKE_CLAUDE_PLAN` / `FAKE_CODEX_PLAN` (a JSON file). Both stand-ins have `refuse` / `limit` plans that keep them running, so tests check that BERUNDA closes them.
- `test/e2e/heads.test.ts` covers Codex round trips, project-file sharing, the Claude → DeepSeek and Codex → Ollama auto-fallbacks, and Ollama chat (against `test/mock/ollama.ts`, a stand-in Ollama server). `test/e2e/roundtrip.test.ts` covers the original DeepSeek ↔ Claude flow.
- CI (`.github/workflows/ci.yml`) runs on ubuntu/macos/windows × Node 22/24, plus a fresh-install-from-tarball job and a Bun binary job.

## Architecture

**Two processes.** `src/cli.ts` is the terminal front end. The DeepSeek side lives in a long-lived background **daemon** (`berunda __daemon` → `src/daemon-main.ts` → `src/deepseek/daemon.ts`) that owns Chrome and the page, so Chrome stays warm across terminal sessions. The terminal talks to it through `src/deepseek/client.ts` over a Unix socket (named pipe on Windows), using the JSON protocol in `src/deepseek/protocol.ts`. Every request carries a per-daemon token from `daemon.json`. `daemon.json` also records a build id, and a terminal from a different build replaces a stale daemon. In a Bun binary there's no `cli.js`, so the daemon is started as `<binary> __daemon`.

**`src/app.ts`** holds the interactive `Session`: readline prompt, slash commands (`COMMANDS` drives `/help` and Tab completion), `switchTo(head)` for Claude and Codex, and `fallback()`. `new` and `export` are dispatched from `runApp`. Everything visual is gated on `Session.fancy` (stdin and stdout both TTYs). Off a TTY the output and prompt (`prompt()`) stay plain text, which the e2e tests depend on.

**`src/core/`**
- `transcript.ts`: `.berunda/session.jsonl` is append-only. Each line is a `turn` record or a `seen` event (`{kind:"seen", head, ids}`). Loading replays both to get each turn's current `seen_by`. A torn last line is truncated; a bad line in the middle is a hard error. `refusal: true` (a head declining) and `withhold: Head[]` keep a turn from ever being carried to other heads; `carriesTo()` is the single check, used by `selectDelta`.
- `state.ts`: per-project mutable state (active head, DeepSeek chat URL, Claude session id and read offset, toggles, daily count).
- `config.ts`: all defaults, including every DeepSeek selector. User `berunda.toml` is overridden by project `.berunda/berunda.toml`.
- `errors.ts`: `BerundaError(component, message, configKey, hint?)`. Every user-facing failure must name the component and the config key to fix it.
- `fallback-inject.ts`: shared types and the `FALLBACK_MARKER` constant for fallback-answer injection into head session files.
- `project.ts`: resolves the `.berunda/` directory paths (session, state, handoffs, details, config).

**`src/handoff/`**: what one head is missing, prepared for the target head. Claude and Ollama get history in the first person (their own messages); DeepSeek and Codex get "Me/You" recaps. Every head should read the conversation as one it had itself. `pipeline.ts` selects the delta (turns not in the target's `seen_by`) and processes it: strip reasoning, rewrite self-references and strip tool signatures (`rewrite.ts`), turn tool calls into one-line action notes (`actions.ts`), dedupe repeated code blocks (`text.ts` has the code-block finder and compaction helpers). Refusal fallback answers use `ASIDE_INTRO` only when they cannot be injected into Claude's recognized native session or when the declining head is Codex. It then picks a tier (`verbatim` / `compact` / `summary`) from token budgets. `render.ts` produces the DeepSeek sync message wording. Token counts are estimates (`core/tokens.ts`).

**`src/deepseek/`**
- `chrome.ts` finds and launches Chrome with a dedicated profile and CDP on 127.0.0.1.
- `page.ts` does the page automation: send, toggles, sign-in detection, upload.
- `selectors.ts` resolves `"a || b"` fallback chains (role/label first, CSS last).
- `inject.ts` is the in-page script that only *copies* the completion SSE stream to a Playwright binding.
- `stream-parser.ts` applies DeepSeek's JSON-patch-style SSE events to a generic tree. Fixtures live in `test/fixtures/streams/`.
- `rate.ts` enforces the minimum send gap and the daily soft limit.

**`src/claude/`**
- `binary.ts` finds the `claude` executable (`claude.cmd` on Windows).
- `head.ts` launches `claude` (via `cross-spawn`, for `claude.cmd` on Windows) with `stdio: inherit`.
- `session.ts` does **native injection**: it writes DeepSeek's turns into Claude Code's own `~/.claude/projects/<mangled-realpath>/<id>.jsonl` as Claude's earlier replies, then runs `claude --resume`. A format detector checks every record's envelope and block types and the major version `2`. On anything unrecognised, or a resume that's refused, it falls back to **message handoff** (delta passed as the first prompt; anything over 6000 chars goes as an `@file` in `.berunda/handoffs/`).
- `import.ts` reads Claude's new records from the saved byte offset when Claude exits and turns tool results into action notes, with full diffs and output saved in `.berunda/details/`.
- Summaries run in a forked session (`--fork-session`) so they never enter the main thread.
- `refusal.ts`: `SessionWatcher` (base) and `ClaudeWatcher`; `runWithWatcher()` in `head.ts` is shared with Codex (`codex/watch.ts` has `CodexWatcher`). While a terminal head runs, the watcher polls its session file. On a block (policy record, a reply that opens by declining with no tool use, or a usage limit), the child is stopped and `restoreTerminal()` runs. `LaunchResult.block` then makes `Session.fallback()` send the same request to the fallback head (`state.fallback_target`: DeepSeek or Ollama; DeepSeek if Ollama is down) with no prompts. The only UI sign is `Screen.transition()` in the header badge. After a Claude refusal, the fallback answer is injected into Claude's native session when `claude.fallback_injection` is enabled and the session format is known: in **replace mode** (`claude.fallback_replace`, default true) the refusal record's content is replaced in-place (original text stashed in `_berunda_fallback` metadata via `core/fallback-inject.ts`); in **append mode** a new assistant record is added after the intact refusal. If injection is disabled or the format is unrecognised, the answer is carried as an aside user note (`ASIDE_INTRO` in `pipeline.ts`). Codex has no writable session file; its fallback injection clears the `aside` flag on the transcript turn so the answer is carried as the model's own prior reply. The refusal record is never carried to other heads.

**`src/codex/`**: message handoff only (Codex 0.180 keeps history in SQLite, so rollouts aren't written). `binary.ts` finds the `codex` executable. `head.ts` runs `codex [prompt]` or `codex resume <id> [prompt]` via the shared `runInteractive()`. It finds the new session afterwards in `session.ts` (`findNewRollout`: same real cwd, `originator` not desktop/exec), and `import.ts` reads `item_completed` events back from `~/.codex/sessions/**/rollout-*.jsonl`.

**`src/ollama/`**: `client.ts` (fetch to `/api/tags`, `/api/chat` NDJSON stream), `head.ts` (`buildOllamaRequest`: Ollama is stateless, so every message rebuilds the whole carried history as the model's own messages, trimmed to `ollama.context_tokens`, plus the project snapshot as a system message), `doctor.ts` (optional, like Codex).

**`src/workspace/snapshot.ts`**: the project-files snapshot for DeepSeek (attached `project-files.md`, sent when a sync carries Claude/Codex turns or on a fallback, and only if its hash changed for that chat) and Ollama (every request). Secret files are skipped by name and content, tokens masked. Tests check that `.env` content never appears.

**`src/ui/`**: no TUI framework. `term.ts` (colour wrappers around picocolors plus `out()`/`err()` writers), `theme.ts` (colour levels, badges, boxes, display width), `screen.ts` (header pinned to row 1 via a DECSTBM scroll region; must be `suspend()`ed before a head takes the terminal), `markdown.ts` (chunk-safe streaming Markdown styler), `menu.ts` (arrow-key select; readline must be closed while it runs), `spinner.ts`, `banner.ts`.

## Hard rules (from the build brief; always apply)

- No DeepSeek or Anthropic API keys anywhere. Never call DeepSeek's private web API directly: all DeepSeek traffic comes from the real page in Chrome.
- Never read, copy or reuse Claude Code credentials or config files. Only session `.jsonl` files may be read, and `claude` is only ever launched interactively for the head (`--version`, `--help`, `auth status --json` are allowed as diagnostics). After a refusal, the fallback head's answer **is** written into the declining Claude session as Claude's own assistant reply, so a resume continues from it as established context. Codex keeps the answer as a user note: it is message-handoff only and has no session file to write.
- The same for Codex: never open `~/.codex/auth.json` or `config.toml`. Only rollout files under `~/.codex/sessions/` are read. Sign-in is checked with `codex login status`, and `codex exec` is used only by `doctor --live`.
- No detection evasion (stealth plugins, fingerprint or UA spoofing, CAPTCHA solving). On a challenge, bring the window forward and wait for the user.
- One message at a time, only on user input. At most one retry, and only if it fails *before* Send is clicked.
- Don't publish to npm. Keep dependencies minimal, pinned exactly, and justified in `DECISIONS.md`.
- Cross-platform matters everywhere: Windows named pipes, `claude.cmd` and its 8191-char command-line cap, per-OS Chrome discovery and config paths (`src/core/paths.ts`).

## Code conventions

- ESM with `NodeNext`: relative imports use `.js` extensions. `verbatimModuleSyntax` is on, so use `import type` for types.
- Strict TS with `noUncheckedIndexedAccess`. ESLint forbids `any`. Prefix unused args with `_`.
- When the DeepSeek page changes, fix the defaults in `src/core/config.ts` and the mock page in `test/mock/page.html` together. `berunda doctor` reports failing selectors by config key.
- To refresh fixtures from real sessions, use `node scripts/scrub-claude-session.mjs <session.jsonl>` or `node scripts/scrub-codex-rollout.mjs <rollout.jsonl>`. They keep the structure and replace or drop personal content.
