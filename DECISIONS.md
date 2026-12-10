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
