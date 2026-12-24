# AGENTS.md

This file provides guidance to Codex (claude.ai/code) when working with code in this repository.

## What this is

BERUNDA is a Node/TypeScript CLI that keeps one long-running chat moving between two "heads": **DeepSeek** (the real chat.deepseek.com page, driven in the user's own Chrome via Playwright over CDP) and **Codex** (the official `Codex` binary, launched interactively). A shared transcript in the project's `.berunda/` folder is the "body".

`BERUNDA_SPEC.md` (local, untracked) is the source of truth for behaviour. `DECISIONS.md` records every choice where the spec left room: live DeepSeek page selectors and stream format, the Codex session-file format, and dependency justifications. Read the relevant section before changing a head or the handoff engine, and append new decisions there.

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

- E2E tests need **Google Chrome installed** but no accounts. They drive a local mock DeepSeek page (`test/mock/`) and a stand-in `Codex` (`test/fake-Codex/`) that writes real-format session files.
- Chrome runs headless in tests by default. Set `BERUNDA_TEST_HEADED=1` to watch it. On Linux CI, `BERUNDA_CHROME_NO_SANDBOX=1` is set.
- `test/e2e/cli.test.ts` builds `dist/` itself. Set `BERUNDA_TEST_BIN=<path>` to run it against an installed `berunda` or a single-file binary instead.
- Isolation env vars used by tests: `BERUNDA_CONFIG_DIR`, `BERUNDA_DATA_DIR`, `BERUNDA_SOCKET`.
- CI (`.github/workflows/ci.yml`) runs on ubuntu/macos/windows × Node 22/24, plus a fresh-install-from-tarball job and a Bun binary job.

## Architecture

**Two processes.** `src/cli.ts` is the terminal front end. The DeepSeek side lives in a long-lived background **daemon** (`berunda __daemon` → `src/daemon-main.ts` → `src/deepseek/daemon.ts`) that owns Chrome and the page, so Chrome stays warm across terminal sessions. The terminal talks to it through `src/deepseek/client.ts` over a Unix socket (named pipe on Windows), using the JSON protocol in `src/deepseek/protocol.ts`. Every request carries a per-daemon token from `daemon.json`. `daemon.json` also records a build id, and a terminal from a different build replaces a stale daemon. In a Bun binary there's no `cli.js`, so the daemon is started as `<binary> __daemon`.

**`src/app.ts`** holds the interactive `Session`: readline prompt, slash commands (`/Codex`, `/deepseek`, `/think`, …), and the switch logic between heads. `new` and `export` are dispatched from `runApp`.

**`src/core/`**
- `transcript.ts`: `.berunda/session.jsonl` is append-only. Each line is a `turn` record or a `seen` event (`{kind:"seen", head, ids}`). Loading replays both to get each turn's current `seen_by`. A torn last line is truncated; a bad line in the middle is a hard error.
- `state.ts`: per-project mutable state (active head, DeepSeek chat URL, Codex session id and read offset, toggles, daily count).
- `config.ts`: all defaults, including every DeepSeek selector. User `berunda.toml` is overridden by project `.berunda/berunda.toml`.
- `errors.ts`: `BerundaError(component, message, configKey, hint?)`. Every user-facing failure must name the component and the config key to fix it.

**`src/handoff/`**: what one head is missing, prepared for the other. `pipeline.ts` selects the delta (turns not in the target's `seen_by`) and processes it: strip reasoning, rewrite self-references (`rewrite.ts`), turn tool calls into one-line action notes (`actions.ts`), dedupe repeated code blocks. It then picks a tier (`verbatim` / `compact` / `summary`) from token budgets. `render.ts` produces the DeepSeek sync message wording. Token counts are estimates (`core/tokens.ts`).

**`src/deepseek/`**
- `chrome.ts` finds and launches Chrome with a dedicated profile and CDP on 127.0.0.1.
- `page.ts` does the page automation: send, toggles, sign-in detection, upload.
- `selectors.ts` resolves `"a || b"` fallback chains (role/label first, CSS last).
- `inject.ts` is the in-page script that only *copies* the completion SSE stream to a Playwright binding.
- `stream-parser.ts` applies DeepSeek's JSON-patch-style SSE events to a generic tree. Fixtures live in `test/fixtures/streams/`.
- `rate.ts` enforces the minimum send gap and the daily soft limit.

**`src/Codex/`**
- `head.ts` launches `Codex` (via `cross-spawn`, for `claude.cmd` on Windows) with `stdio: inherit`.
- `session.ts` does **native injection**: it writes DeepSeek's turns into Codex's own `~/.Codex/projects/<mangled-realpath>/<id>.jsonl` as Codex's earlier replies, then runs `Codex --resume`. A format detector checks every record's envelope and block types and the major version `2`. On anything unrecognised, or a resume that's refused, it falls back to **message handoff** (delta passed as the first prompt; anything over 6000 chars goes as an `@file` in `.berunda/handoffs/`).
- `import.ts` reads Codex's new records from the saved byte offset when Codex exits and turns tool results into action notes, with full diffs and output saved in `.berunda/details/`.
- Summaries run in a forked session (`--fork-session`) so they never enter the main thread.

## Hard rules (from the build brief; always apply)

- No DeepSeek or Anthropic API keys anywhere. Never call DeepSeek's private web API directly: all DeepSeek traffic comes from the real page in Chrome.
- Never read, copy or reuse Codex credentials or config files. Only session `.jsonl` files may be read, and `Codex` is only ever launched interactively for the head (`--version`, `--help`, `auth status --json` are allowed as diagnostics).
- No detection evasion (stealth plugins, fingerprint or UA spoofing, CAPTCHA solving). On a challenge, bring the window forward and wait for the user.
- One message at a time, only on user input. At most one retry, and only if it fails *before* Send is clicked.
- Don't publish to npm. Keep dependencies minimal, pinned exactly, and justified in `DECISIONS.md`.
- Cross-platform matters everywhere: Windows named pipes, `claude.cmd` and its 8191-char command-line cap, per-OS Chrome discovery and config paths (`src/core/paths.ts`).

## Code conventions

- ESM with `NodeNext`: relative imports use `.js` extensions. `verbatimModuleSyntax` is on, so use `import type` for types.
- Strict TS with `noUncheckedIndexedAccess`. ESLint forbids `any`. Prefix unused args with `_`.
- When the DeepSeek page changes, fix the defaults in `src/core/config.ts` and the mock page in `test/mock/page.html` together. `berunda doctor` reports failing selectors by config key.
- To refresh the Codex session fixture from a real session, use `node scripts/scrub-Codex-session.mjs <session.jsonl>`. It keeps the structure and replaces all content.
