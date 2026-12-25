# BERUNDA build decisions

Choices made during the build where the spec left room, and why. Newest
decisions are appended to the end of each section.

## Environment

- **Node and Chrome installed on the build machine.** The macOS build machine had
  neither. Node 26.15 was installed with Homebrew (`brew install node`) and Google
  Chrome with `brew install --cask google-chrome`. Both are listed as user
  requirements in the spec. The package itself supports Node `>=22.13`
  (Vitest 5's floor), and CI runs Node 22 and 24.

## Dependencies

Runtime (all pinned to exact versions, lockfile committed, `ignore-scripts=true` in `.npmrc`):

| Package | Why |
| --- | --- |
| `playwright-core` 1.65.2 | Attaches to the user's own Chrome over CDP. `-core` ships no browser download and has no install script. |
| `cross-spawn` 8.0.0 | Spawns `claude` correctly on Windows (`claude.cmd` shims, quoting) as well as macOS and Linux. 7.x has open Windows command-injection advisories, so 8.0.0. |
| `smol-toml` 1.9.1 | TOML parser for `berunda.toml`. Small, no dependencies, spec-compliant. |
| `picocolors` 1.1.1 | Terminal colours (dim reasoning, prompt). Tiny, no dependencies, respects `NO_COLOR`. |

The spec asks for "a terminal UI library for the prompt and streaming output".
Node's built-in `readline` handles the prompt, history and line editing, so the
only extra UI dependency is `picocolors` for colour. A full TUI framework (Ink and
similar) would add React and dozens of transitive packages for no gain, and it
would fight with handing the raw terminal over to `claude`.

Dev only: `typescript` 6.0.3 (typescript-eslint 8.75 supports TypeScript `<6.1`,
so TypeScript 7 isn't usable yet), `typescript-eslint`, `eslint`, `@eslint/js`,
`vitest`, `@types/node`.

## Transcript

- **seen_by updates are appended as events.** The spec requires both a `seen_by`
  field per turn and a log that is "never rewritten in place". Each line of
  `session.jsonl` is therefore either a turn record (`"kind":"turn"`, with the
  `seen_by` it had when written) or a seen event (`"kind":"seen","head":…,"ids":[…]`).
  Loading replays both, so each turn's effective `seen_by` is always current.
- **Crash recovery.** A trailing line without a newline, or a final line that
  fails to parse, is a torn write: it is dropped and the file is truncated back
  to the last good newline. A bad line *in the middle* means real damage, and
  BERUNDA refuses to start rather than guess.
- **Token estimate.** Neither provider gives us a tokenizer. About four
  characters per token for Latin text and one per CJK character. Only used for
  budgeting and tiers, where rough is fine.
- **User turns are logged only once the active head accepted them.** A send that
  fails is reported and not logged, so a later handoff can never carry a message
  the user thinks was never sent.

## Handoff engine

- **DeepSeek syncs ride along with your next message.** On a switch back to
  DeepSeek nothing is sent right away. The sync is put in front of the next
  thing you type and sent as one message, so DeepSeek answers your actual
  question rather than acknowledging the sync. That saves one DeepSeek message
  per switch and matches "one message at a time, only on user input".
- **Code dedupe references** read `[same as the code in turn 14, starting \`def login(...)\`]`.
  The turn number follows the spec. The first line is added because neither model
  knows BERUNDA's turn numbers, but both can match a first line. A block counts as
  "long" at `handoff.dedupe_min_lines` lines (default 8, a new setting).
- **Compaction keeps** headings and list items (shortened), the first paragraph,
  the first sentence of each later paragraph, and the first 4 lines of each code
  block, for every item except the last `handoff.keep_last_turns`. If the
  compacted delta is still over `local_compact_max_tokens`, the tier becomes
  "summary".
- **Summary placement for Claude.** Claude's history must alternate user and
  assistant turns. When a summary replaces older turns, the first of those user
  messages stays in front (compacted), then the summary as Claude's own reply,
  then the kept turns word for word.
- **Preview choices.** `full` sends every turn word for word; `compact` uses the
  tier's treatment (local compaction, or a source-model summary); `cancel` sends
  nothing and marks nothing as seen.
- **Self-reference rules** cover "As X, …", "I'm X(, an AI assistant made by Y)",
  "My name is X", "an AI assistant developed by Y", "X here!" and "I, X, …", for
  each head's product and model names. They apply only to assistant text carried
  to the *other* head. The user's own words are never rewritten.
- **Sync header wording** (open question in the spec): see
  `src/handoff/render.ts`. It says the turns are "our same conversation", labels
  the turns `Me`/`You`, and asks DeepSeek not to mention a sync, pasted context,
  a recap or another assistant. Results from the live site are recorded under
  "DeepSeek head" below.

## DeepSeek head

- **Live page, inspected 10 Dec 2026 (Chrome 159).** Message box: a `<textarea>`
  with placeholder "Message DeepSeek" (accessible name, so `role=textbox[name=…]`
  works). DeepThink and Search are `div.ds-toggle-button` elements with
  `aria-pressed` and a text label, but **no ARIA role**, so role selectors can't
  find them and the defaults use `[aria-pressed]:has-text("DeepThink")`. Send is
  an unlabeled `div[role=button].ds-button--primary.ds-button--filled.ds-button--circle`,
  disabled through the `ds-button--disabled` class. Upload is a hidden
  `input[type=file]`. The reply is `.ds-markdown.ds-assistant-message-main-content`.
  DeepThink reasoning is a separate `.ds-think-content .ds-markdown`, which the
  page-text fallback skips. Each selector keeps role and label alternatives first
  (joined with `||`) in case DeepSeek adds proper roles later.
- **Reply stream format (live).** SSE from `/api/v0/chat/completion`. There's a
  snapshot event `{"v":{"response":{…,"fragments":[…]}}}`, then patches
  `{"p":"response/fragments/-1/content","o":"APPEND","v":"…"}` and bare `{"v":"…"}`
  continuations. When the reply moves from reasoning to answer, the whole
  `response/fragments` array is replaced (no `o`, i.e. SET) with the final THINK
  fragment and a new RESPONSE fragment. A `BATCH` carries usage and `quasi_status`,
  then `response/status` is SET to `FINISHED`. Extra events: `ready`,
  `update_session`, `update_chat_status`, `title`, `close`. The parser applies
  the patches to a generic tree rather than matching shapes, so it also handles
  the older `response/content` / `thinking_content` format. A scrubbed live
  sample (test prompt only) is in `test/fixtures/streams/`.
- **Toggles: who wins.** The daemon remembers the toggle state it last saw or
  set on the page. A toggle that differs from that on the next send was
  clicked in the browser, so it's adopted as the new desired state. A toggle
  changed with `/think` or `/search` since the last send is set on the page,
  even if the browser also changed it. On a fresh daemon the terminal's
  desired state (default on) is applied.
- **Paste = `keyboard.insertText`.** CDP `Input.insertText` delivers the whole
  text as one input, as a paste does, without touching the user's clipboard.
- **Daemon security.** Unix socket in a 0700 folder with 0600 permissions, or a
  named pipe on Windows. Because a Windows named pipe's default ACL lets other
  local accounts open it for reading, every request also carries a random
  per-daemon token from `daemon.json` in the user's data folder (mode 0600).
- **One message at a time.** Requests that touch the page run one after
  another. A minimum gap (`deepseek.min_send_gap_s`, default 4s) is enforced
  in the daemon. A failure *before* Send is clicked is retried once after
  `deepseek.retry_wait_s` (default 10s); once Send has been clicked it is never
  retried. The daily count is a warning only (`deepseek.daily_soft_limit`, default 300).
- **Windowless Chrome on macOS.** Closing Chrome's last window leaves Chrome
  running with no windows, and Playwright can't attach to it in that state
  ("Browser context management is not supported"). When BERUNDA reuses a
  running Chrome with no tabs, it first opens a window through CDP
  `Target.createTarget`, the same as clicking the Dock icon.
- **Graceful Chrome shutdown.** `berunda stop` closes Chrome with CDP
  `Browser.close`, as quitting it would, so the profile (where DeepSeek keeps
  its sign-in) is saved. A hard kill happens only if Chrome hasn't exited
  after 10s.
- **Signed-in detection needs positive evidence.** Right after load, the page
  briefly shows neither the chat box nor the sign-in form and may still
  redirect. Signed in means the message box is showing and no sign-in form is,
  and it's confirmed twice. Signed out is announced only on the sign-in page
  or after it has lasted 4 seconds.
- **Stale daemons.** `daemon.json` records a build id (version + mtime of the
  CLI entry). A terminal from a different build stops the old daemon and starts
  its own.
- **`BERUNDA_DEBUG_STREAM_DIR`** (off by default) makes the daemon write raw
  reply streams to that folder. It was used once to record the live format.
  `BERUNDA_CHROME_NO_SANDBOX=1` exists only for CI containers whose kernel
  blocks Chrome's sandbox.
- **`doctor --live` uses a throwaway chat.** The DeepSeek test prompt
  ("Reply with only the word: pong", DeepThink and Search off) goes to a new
  chat, so it never lands in the session's thread.
- **Defaults kept:** `min_send_gap_s = 4` and `daily_soft_limit = 300` (open
  question in the spec). Four seconds is under the time a person takes to read
  a reply and type the next message; 300 a day is well above normal heavy use.

## Claude head

- **Flags verified with `claude --help` (Claude Code 2.1.341):** `--session-id <uuid>`,
  `-r/--resume [id]`, `--fork-session` (with `--resume`). The sign-in check runs
  `claude auth status --json` and reads only `loggedIn` and `authMethod`.
  BERUNDA never opens Claude's credential or config files. `--version`, `--help`
  and `auth status` are diagnostics; the Claude *head* is only ever launched
  interactively, with `stdio: inherit`.
- **Session file format (inspected, `.jsonl` only).** Each conversation record
  (`type` user/assistant) carries `uuid`, `parentUuid`, `isSidechain`,
  `sessionId`, `timestamp`, `cwd`, `version`, `userType`, `entrypoint`,
  `message`. An assistant reply is split into one record per content block,
  sharing `message.id`. Tool results are `user` records with `tool_result`
  blocks plus a structured `toolUseResult` (Edit/Write: `structuredPatch` hunks;
  Bash: `stdout`/`stderr`). Many other record types (mode, snapshots, titles,
  request metadata) sit alongside and are ignored. The project folder is the
  **real path** of the working directory with every non-alphanumeric character
  turned into `-` (macOS `/var` → `/private/var` matters).
- **Format detector.** Before every write: each user/assistant record must have
  the envelope fields above with the right types, `message.role` must match, and
  every content block type must be one BERUNDA knows; the recorded version
  must be major `2`. On anything else, or when the last turn is an
  unfinished tool call, BERUNDA uses message handoff for that switch. Before the
  first switch (no file yet), the newest session file Claude wrote anywhere is
  checked instead.
- **Injected records** copy Claude Code's own envelope. Assistant records carry
  the model of the session's last real reply (`<synthetic>` if there is none), a
  `msg_berunda_…` id, `stop_reason: end_turn` and zero usage. **Verified live on
  10 Dec 2026:** Claude Code 2.1.341 resumed a session file written entirely by
  BERUNDA and continued its chain natively.
- **No double import.** After injecting, the saved read offset moves to the new
  end of the file, so BERUNDA never re-imports its own records. Claude's turns
  are read from that offset when Claude exits.
- **Refused resume → fallback.** If `claude --resume` exits non-zero within 8s
  without writing anything, the session is treated as rejected and BERUNDA
  starts a fresh message-handoff session for that switch.
- **Message handoff** passes the delta as Claude's first prompt (`--session-id`,
  later `--resume`). Above 6000 characters it's written to `.berunda/handoffs/`
  and referenced with an `@file` mention, because Windows `cmd.exe` (which runs
  `claude.cmd`) caps command lines at 8191 characters. That prompt is plumbing
  and isn't imported back as a user turn.
- **Action notes from imports.** Edit/MultiEdit/Write count `+`/`−` lines from
  `structuredPatch` (a new file counts its lines). Bash gives `exit N`, from
  "Exit code N" in the result, or 0/1 from `is_error`. Read, Grep/Glob, WebSearch
  and WebFetch become read/search notes. Bookkeeping tools (TodoWrite,
  ToolSearch, AskUserQuestion, plan mode, Skill) are skipped. Diffs and command
  output go to `.berunda/details/` behind `detail_ref`. Thinking blocks,
  sidechains (subagents) and Claude Code's own plumbing messages (slash-command
  echoes, caveats, interrupts) are never imported.
- **Forked summaries** run `claude --resume <id> --fork-session --session-id <new> "<request>"`
  interactively. You see Claude write the summary and type `/exit`, and BERUNDA
  reads the last reply from the fork's file. The request never enters the main
  session or `session.jsonl`.
- **`doctor --live` for Claude** opens Claude Code interactively with a one-line
  test prompt in a new session. You type `/exit` after it replies, and the
  reply is read from that session's file.

## Packaging

- **npm install from a packed tarball is the main install path.** No npm publish
  (hard rule). `npm pack` gives a 50 kB tarball with 35 files; CI installs it
  globally into a clean prefix on Windows, macOS and Linux and runs a first
  session with the installed `berunda` (`test/e2e/cli.test.ts`).
- **Bun single-file binary: works.** Bun 1.4.5 `bun build --compile src/cli.ts`
  gives a 96 MB executable. On macOS arm64 it passed the same first-session
  tests: chat through Playwright over CDP, daemon, export, `new`, doctor. In a
  compiled binary there's no `cli.js`, so the daemon is started as
  `<binary> __daemon`. CI builds and tests a binary on all three OSes and uploads
  it as a workflow artifact. It's optional: the binary is built from the same
  pinned lockfile and has no auto-update.
- **Node single-executable (SEA): doesn't work.** Homebrew's Node has SEA
  disabled. The official Node 26.15.0 build (checksum verified) builds the
  executable, but it fails at startup: inside SEA, `require` only loads
  built-ins, and playwright-core reads its own `package.json` and other files
  at runtime (`ERR_UNKNOWN_BUILTIN_MODULE: …/playwright-core/package.json`).
  Getting it to work would mean patching Playwright or shipping it beside the
  binary, which defeats the point of a single file. Not pursued.

## Codex head

- **Verified with Codex CLI 0.180.0 (24 Dec 2026).** `codex [PROMPT]` starts an
  interactive session with a first prompt. `codex resume <id> [PROMPT]` continues one.
  `codex login status` prints "Logged in using ChatGPT" (exit 0). BERUNDA reads only that
  output and never opens `~/.codex/auth.json` or `config.toml`. There is no
  `--session-id` flag: Codex picks the id, and BERUNDA finds the new rollout afterwards
  by its `session_meta` (same real cwd, started after the launch,
  `originator: "codex-tui"`). Sessions from `codex exec` and the Codex desktop app in
  the same folder are skipped.
- **Rollout format (inspected).** `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`.
  The first line is `session_meta` (~20 kB: it embeds the base instructions). Every finished
  step is an `event_msg` with `type: "item_completed"` and an `item` of type
  `UserMessage`, `AgentMessage` (`phase: commentary | final_answer`),
  `CommandExecution` (`command: [shell, "-lc", script]`, `exit_code`,
  `aggregated_output`, `parsed_cmd`) or `FileChange` (`changes` keyed by absolute path:
  `add` with `content`, `update` with `unified_diff` and `move_path`). The import reads
  those typed items. It falls back to `event_msg` `user_message` / `agent_message` for
  rollouts that have no `item_completed`. A resumed session appends to the same file,
  so a byte offset works as it does for Claude. Two scrubbed probe sessions are in
  `test/fixtures/codex/` (made with `scripts/scrub-codex-rollout.mjs`).
- **Message handoff only.** Codex 0.180 also keeps thread history in SQLite
  (`thread_history_*.sqlite`, `history_mode: "paginated"`), and its rollout records
  carry ordinals and history sequence numbers. Writing past turns into a rollout would be
  guesswork that Codex might ignore or reject, so history goes to Codex as a message,
  the same as Claude's message mode. Recaps over 6000 characters, or with line breaks
  when `codex.cmd` runs through `cmd.exe`, go to `.berunda/handoffs/`, and the prompt asks
  Codex to read that file (Codex has no `@file` argument).
- **Voice.** Claude gets carried history as its own records, in the first person ("I
  edited"). DeepSeek and Codex get a recap addressed to them ("You edited"). Action notes
  now record which head made them, and reads only merge within one head's run.
- **Summaries.** Codex has no forked sessions, so it can't write the summary-tier
  summary. The summary source is the head with the most words in the delta that *can*
  summarize (DeepSeek or Claude). With none, an oversized delta goes compacted.
- **Doctor.** Codex is optional: when it isn't installed, `berunda doctor` says so and
  carries on. `doctor --live` uses `codex exec -s read-only` with the pong prompt.

## Auto-fallback (Claude → DeepSeek, later also Codex → DeepSeek or Ollama)

- **What counts as a block.** (1) Claude Code's API error record for a Usage Policy
  refusal (`isApiErrorMessage`, refusal wording, or `stop_reason: "refusal"`). (2) A
  finished reply (`stop_reason` `end_turn`) to a user request, in a turn that used no
  tools, whose opening sentence declines ("I can't help with…", "I won't write…",
  "I need to decline…", "That's not something I can…"). (3) With
  `claude.fallback_on_limit`, a usage or rate-limit notice (`error: "rate_limit"`, 429).
  The patterns need a declining verb right after "I can't", so "I can't find the file"
  doesn't count. `claude.refusal_pattern` adds a pattern of your own. Inspecting real
  sessions showed that every assistant record carries its final `stop_reason`, so the
  end of a reply is reliable. A 2.5 s quiet period covers records that have none.
- **How.** While `claude` runs, a watcher polls its session file every 400 ms from the
  offset BERUNDA injected up to. On a block it waits 600 ms (so Claude Code finishes its
  write), then stops Claude with SIGTERM (SIGKILL after 3 s; `taskkill /T /F` on
  Windows, where `claude.cmd` runs under `cmd.exe`). It then resets terminal modes
  Claude may have left on (raw mode, hidden cursor, bracketed paste, mouse reporting,
  the kitty keyboard mode). The import runs as usual, and the request is sent to
  DeepSeek straight away with the sync of what DeepSeek missed. There's no preview
  question: the tier's local treatment is used, never the summary that needs an
  extra message. No notices print. The header badge animates from Claude to DeepSeek
  and keeps "↩ auto" (or "↩ limit"). Off a terminal, one `[✶ claude → ◆ deepseek]`
  line stands in for the badge.
- **One message, on user input.** The request DeepSeek receives is the one the user
  typed into Claude a moment before. It is still one message and is never retried. The
  existing gap and daily limit apply.
- **What is carried where.** The declining reply is flagged `refusal` and never
  carried to another head, which would otherwise get it as its own words. The user's
  request is logged once (imported from the head) and marked seen by the fallback head
  when the send succeeds. **Superseded 2026-12-24:** after a *refusal*, the fallback
  answer was logged with `aside: [<head that declined>]` and shown to the declining
  head as a user note. That decision avoided writing the answer as the head's own
  words. The amended brief replaces it with an append after the intact refusal record.
  After a usage *limit*, the answer is carried over as usual. Claude Code's and Codex's
  own notices (limits, network errors) are not imported as their words at all.
- **Switch.** `/auto on|off` per session (kept in `state.json`) covers both heads;
  `claude.auto_fallback` and `codex.auto_fallback` turn each off for good.

- **2026-12-24 — Claude refusal fallback injection (amended 2026-12-25).**
  After a Claude refusal, replace the refusal record's content with the fallback
  answer (`claude.fallback_replace`, default `true`). The original refusal text is
  stashed in `_berunda_fallback.original_text` metadata on the replaced record,
  alongside the source head and timestamp. The record envelope (uuid, parentUuid,
  timestamps) is preserved, so the chain stays valid. Multi-fragment grouping only
  collects adjacent assistant records with the same `message.id` to prevent
  cross-invocation collisions. When `fallback_replace` is `false`, the previous
  append mode still applies: the fallback answer is appended as a new Claude
  assistant record via the strict native session writer. Both modes advance
  `claude_read_offset` and `claude_leaf_uuid`, mark the answer `seen_by: [fallback,
  "claude"]` (Claude has the answer in its session), and check idempotency via
  `FALLBACK_MARKER`. If injection is disabled, the session is missing, the mode is
  message handoff, or format detection rejects it, preserve the `aside` user-note
  behavior for that turn and report the reason. A usage-limit answer follows the
  ordinary carry path, so do not inject or log it twice.
- **2026-12-25 — Codex refusal fallback injection.** Codex has no writable
  session file (it keeps history in SQLite), so injection is at the transcript
  level only: clear `aside` and do *not* add "codex" to `seen_by`. The pipeline
  then carries the fallback answer to Codex as "You: <answer>" (the model's own
  prior reply), which is exactly how message handoff presents assistant turns.
  `codex.fallback_injection` (default `true`) controls this. When off, the answer
  stays an `aside` user note as before.

## Auto-fallback for Codex, and the fallback target

- **Codex blocks.** `CodexWatcher` follows the rollout file (the new session's file is
  found while Codex runs, by the same `findNewRollout` rule). A turn starts at a
  `UserMessage` item. It is judged at `task_complete` (or after 2.5 s of quiet) with
  the same decline patterns. Any tool item (`CommandExecution`, `FileChange`,
  `WebSearch`, `McpToolCall`) means Codex worked, so it is never a refusal. Codex's
  `error` events are classified by wording: policy, flagged or safety means refusal;
  usage limit, rate limit or quota means limit. No real sample of either existed
  locally, so that wording is inferred. The recap prompt is ignored as a request.
- **Target.** `fallback.target` (default `deepseek`) and `/fallback` or `/settings`
  (kept in `state.json`). If the target is Ollama and it isn't reachable or has no
  model, DeepSeek takes over, so an automatic move never ends in an error.
- **After the move**, typed messages go to the head that answered: the conversation
  carries on there, as it does after a manual switch.

## Ollama head

- **HTTP on localhost, no keys.** `/api/version`, `/api/tags` and streamed `/api/chat`
  (NDJSON) through Node's `fetch`, with no new dependency. The host is `ollama.host`,
  or `$OLLAMA_HOST` (scheme added, `0.0.0.0` read as `127.0.0.1`), or
  `http://127.0.0.1:11434`.
- **A chat head, like DeepSeek.** It runs at BERUNDA's own prompt; `state.chat_head`
  says where typed messages go. Exiting Claude or Codex returns to the chat head you
  came from.
- **Whole history, every message.** Ollama is stateless, so each message carries every
  turn that may go to Ollama, as real `user`/`assistant` messages in the model's voice
  (`I edited …`). The usual rewrites and signature stripping apply. Code dedupe doesn't:
  its "same as turn N" references mean nothing without turn numbers. Messages are
  dropped from the oldest end to fit 75 % of `ollama.context_tokens`, sent as `num_ctx`.
  The rest is room for the reply. `seen_by` still records what Ollama got, for `/status`.
- **Model.** `/ollama <name>` (prefix match), a menu when several are installed, else
  `ollama.model`, else the first installed one.
- **`/attach` and `/detail`** put the file's text inline, since Ollama takes no uploads.

## Signatures

- Besides the self-reference rewrites, `stripSignatures` drops, outside fenced code:
  "Generated with/by …" lines naming a model or tool, `Co-Authored-By:` trailers naming
  one, bare sign-off lines ("— Claude"), and the chat page's own AI disclaimers. It
  applies only to text carried from one head to another (`handoff.strip_signatures`).
  Code blocks are left alone so a commit template or a quoted log survives.
- The DeepSeek sync header no longer says "or any other assistant", which itself hinted
  at one.
- Local models get the widest self-name pattern (Llama, Qwen, Mistral, Gemma, Phi,
  DeepSeek, …), because one can claim to be any family.

## Project files for DeepSeek and Ollama

- **What.** `git ls-files -co --exclude-standard` (tracked plus untracked, not ignored)
  when the folder is a repository, else a walk that skips dependency and build folders.
  `.git`, `.berunda`, `node_modules` and the like are never included.
- **Secrets never go.** Skipped by name: `.env*` (not `.env.example` and the like), key
  and certificate files, `id_*` SSH keys, `.npmrc`, `.pypirc`, `.netrc`, `auth.json`,
  `credentials*`, `secrets*`, service-account JSON, `terraform.tfvars`, and anything
  under `.ssh`, `.aws`, `.gnupg`, `.docker`, `.kube`, `.codex` or `.claude`. Skipped by
  content: any file holding a private-key block. Masked wherever they appear: AWS key
  ids, GitHub, OpenAI and Anthropic-style, Slack, Google and GitLab tokens, and JWTs.
  `workspace.exclude` adds a regex of your own. Binary files (by extension or a NUL
  byte) are skipped too.
- **Size.** At most `max_files` listed, `max_file_kb` per file, and `max_total_kb` in
  all. What doesn't fit is named under "Not included".
- **When, for DeepSeek.** As an attached `project-files.md`, when a sync carries turns
  from Claude or Codex, or on an auto-fallback, and only if the snapshot's hash differs
  from what this DeepSeek chat last got. A new chat always gets it again.
  `/workspace send` attaches it now.
- **For Ollama**, as a system message on every request, capped at 40 % of the context
  window.
- **On by default** (`workspace.share`), because it was asked for. `/workspace` shows
  what would go and what was left out; `/workspace off` and `workspace.share = false`
  stop it.

## Terminal UI

- **No new dependencies.** Node's `readline` plus ANSI sequences. picocolors still
  decides whether colour is on (NO_COLOR, not a TTY). On top of that BERUNDA uses
  truecolor when `COLORTERM` says so, xterm-256 otherwise, and 16 colours as a last resort.
- **Pinned header.** A scroll region (`DECSTBM`, rows 2…N) keeps row 1 fixed. The header
  is redrawn with save/restore cursor, so streaming output and readline are untouched.
  It is re-applied on resize, given up (region reset, screen cleared) before `claude` or
  `codex` takes the terminal, and taken again afterwards. `ui.header = false` turns it off.
- **Everything fancy is TTY-only.** Off a terminal (pipes, tests, CI) the output is the
  plain text it was, with the same prompt and wording, so scripts and the e2e tests see
  no difference.
- **Streaming Markdown** is styled chunk by chunk by a small state machine. Markers split
  across chunks are held back until the next chunk decides them. A unit test checks that
  the result is the same however the stream is chunked.
- **Menus.** The handoff preview is an arrow-key menu in a terminal (readline is closed
  while it runs, as it is for a head). Off a terminal it keeps the typed
  `[f]ull · [c]ompact · [x] cancel`. Ctrl+C first clears the line, and twice quits.
