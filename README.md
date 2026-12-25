# BERUNDA

One long-running chat that moves between **DeepSeek** (your DeepSeek web
account, in a real Chrome window), **Claude** (Claude Code on your Claude
subscription), **Codex** (the OpenAI Codex CLI on your ChatGPT sign-in) and a
**local model** running in Ollama, without losing context. There are no API
keys and no pay-as-you-go billing.

The name comes from the Gandaberunda, the two-headed bird of Hindu mythology.
The shared transcript is the body; DeepSeek, Claude, Codex and Ollama are its heads.

```
◆ deepseek ●think ●search ❯ let's design the rate limiter for auth.py
…DeepSeek replies, streaming, Markdown styled…
◆ deepseek ●think ●search ❯ /claude
→ Claude Code opens in this terminal, already holding the whole conversation.
  Claude edits files and runs commands as usual. Exit Claude to come back.
← back to DeepSeek · 4 turns and 3 action notes from Claude Code
◆ deepseek ●think ●search ❯ /codex
→ Codex opens with the conversation as its first message. Exit Codex to come back.
◆ deepseek ●think ●search ❯ what did you two just change?
◆ deepseek ●think ●search ❯ /ollama
◈ ollama llama3.2:latest ❯ and now, offline: summarise the plan
```

In a terminal, BERUNDA pins a header bar to the top row. The active head's
badge sits in its top-right corner.

<p align="center">
  <img src="assets/screen-start.png" alt="BERUNDA starting in a project: banner, session card, a DeepSeek reply with its reasoning, then /claude handing the conversation to Claude Code" width="760">
</p>

Back from Claude Code, DeepSeek gets what Claude did with your next message,
and `/ollama` moves the same conversation to a local model:

<p align="center">
  <img src="assets/screen-heads.png" alt="Returning from Claude Code to DeepSeek, then switching to a local Ollama model" width="760">
</p>

## How it works

- **Shared transcript.** Every turn is appended to `.berunda/session.jsonl` in
  the project folder. Each turn records which heads have already seen it
  (`seen_by`), so a switch carries only what the other head is missing.
- **Claude: native continuity.** DeepSeek's replies are written into Claude
  Code's own session file as Claude's earlier replies, and BERUNDA runs
  `claude --resume`. Claude gets no handoff message; the history is simply
  there. If Claude Code ever changes that file format, BERUNDA notices and
  sends the missing turns as Claude's first message instead.
- **DeepSeek: a sync message.** The web chat can't take inserted past
  replies, so Claude's turns and actions travel with your next message,
  presented as DeepSeek's own ("You edited `src/auth.py` (+12 −3)"). Large syncs
  go as an attached `.md` file.
- **Small handoffs.** Before anything is sent, BERUNDA strips reasoning and
  boilerplate, rewrites lines where a model names itself, turns tool calls into
  one-line notes, and replaces repeated code with references. Large deltas are
  compacted locally; only very large ones cost one extra summary message.
  Before a big switch you see `handoff → claude: ~2.1k tokens (compacted from 9.4k)`
  and choose full, compact or cancel.
- **Codex: a message, then its own session.** Codex 0.180 keeps thread
  history in its own database as well as in its rollout files, so BERUNDA
  doesn't write into them. The first `/codex` starts `codex` with the missing
  turns as its first prompt, presented as its own. Later switches run
  `codex resume <id>` with only what it missed. When Codex exits, BERUNDA reads
  back its replies, the commands it ran and the files it changed from
  `~/.codex/sessions/`. A long recap goes as a file in `.berunda/handoffs/`
  that Codex is asked to read.
- **Ollama: the whole conversation, every time.** `/ollama` moves your typed
  messages to a local model. Ollama keeps no history, so every message carries
  the whole conversation as real chat messages in the model's own voice,
  trimmed from the oldest end to fit `ollama.context_tokens`. `/deepseek`
  moves back, carrying Ollama's turns along like any other head's.
- **No other model's signature.** Every head sees the conversation as one it
  has had itself: replies from other heads arrive as its own, lines where a
  model names itself are rewritten, and tool signatures ("Generated with …",
  AI co-author trailers, "— Claude" sign-offs) are dropped outside code blocks.
- **Project files for the chat heads.** Claude and Codex work in your project
  folder; DeepSeek and Ollama can't see it, so BERUNDA sends them a snapshot.
  When the conversation comes back to DeepSeek from Claude or Codex (or moves
  there on its own), the current files go along as an attached
  `project-files.md`, only when they changed since that chat last got them.
  Ollama gets them with every message. Secrets never go: `.env` files, keys,
  credential and token files are skipped, files holding a private key are
  skipped, and token-shaped strings are masked. `/workspace` shows what would
  be sent; `/workspace off` stops it.
- **Auto-fallback when Claude or Codex blocks.** While Claude Code or Codex
  runs, BERUNDA follows its session file. If it declines a request (a policy
  block, or a reply that opens by declining and uses no tools) or hits its
  usage limit, BERUNDA closes it and sends that same request, with the
  conversation so far, to the fallback head: DeepSeek, or your local model
  (`/fallback ollama`, or `/settings`). You do nothing. The badge in the
  top-right corner sliding from **CLAUDE CODE** to **DEEPSEEK** (with "↩ auto")
  is the only sign. If Ollama is chosen but not running, DeepSeek takes it.
  The refusal is never shown to another head. After a Claude refusal, the
  fallback answer is written into Claude's native session as Claude's own
  assistant reply (`claude.fallback_injection = true` by default), so a later
  resume continues from it. By default it replaces the refusal record in place
  (`claude.fallback_replace = true`; the original text is stashed in metadata);
  set it to `false` to append a new record instead. If injection is disabled or
  the session format is not recognized, BERUNDA keeps it as a user note. Codex
  has no writable session file, but `codex.fallback_injection` (default `true`)
  presents the fallback answer as Codex's own prior reply in the next handoff,
  so the conversation reads as continuous. After a usage limit, the answer is
  carried over as usual. Turn this off with `/auto off`.

  <img src="assets/screen-fallback.png" alt="After Claude Code hit its usage limit, DeepSeek answers the same request; the header badge reads ↩ limit" width="640">
- **The real page, the real binary.** BERUNDA drives chat.deepseek.com in your
  installed Chrome with a dedicated profile, and never calls DeepSeek's API
  itself. On the Claude side it only ever launches the official `claude`
  binary, interactively, and never touches Claude's credentials. Codex is the
  same: only the official `codex` binary, and BERUNDA never opens
  `~/.codex/auth.json` or Codex's config. It asks `codex login status` instead.

## Requirements

- **Google Chrome**, installed normally
- **Claude Code**, installed and signed in (`claude` works in a terminal)
- **Codex CLI** (optional, for `/codex`), installed and signed in (`codex login status` says you are)
- **Ollama** (optional, for `/ollama`), running with at least one model pulled (`ollama pull llama3.2`)
- **Node.js 22.13 or newer** (not needed with a single-file binary)
- A DeepSeek account

## Install

BERUNDA isn't on npm yet. Install from a clone:

```sh
git clone https://github.com/clustercoder/berunda.git
cd berunda
npm ci            # .npmrc sets ignore-scripts=true; nothing runs at install
npm run build
npm pack
npm install -g ./berunda-0.1.0.tgz
```

This works the same on **Windows** (PowerShell or cmd), **macOS** and **Linux**.
On Windows, npm creates `berunda.cmd` on your PATH.

### Updating

There's no need to uninstall first: installing the new tarball replaces the
old one. Your transcripts, `berunda.toml` and the DeepSeek sign-in are kept.

```sh
cd berunda
git pull
npm ci
npm run build
npm pack
berunda stop      # closes the old background daemon and its Chrome window
npm install -g ./berunda-0.1.0.tgz
```

If you skip `berunda stop`, the next `berunda` notices the daemon is from an
older build and replaces it. To remove BERUNDA, run `npm uninstall -g berunda`.

### Optional single-file binaries

CI builds a single executable per OS with Bun
(`bun build --compile src/cli.ts`). You can download them from the workflow
run's artifacts, or build one yourself with `npm run build:binary` (needs Bun
1.4). With a binary, Node.js isn't required.

## First run

```sh
cd your-project
berunda login     # a Chrome window opens: sign in to DeepSeek by hand
berunda doctor    # checks every component
berunda           # start chatting
```

`berunda login` uses a separate Chrome profile just for BERUNDA, and it stays
signed in after that. Your everyday Chrome profile isn't touched.

## Commands

| Shell command | What it does |
| --- | --- |
| `berunda` | Start or resume the session for this folder |
| `berunda login` | Open Chrome to sign in to DeepSeek |
| `berunda doctor [--live]` | Check every component; `--live` also sends one short test prompt to each head |
| `berunda new` | Start a fresh session (the old one is moved to `.berunda/archive/`) |
| `berunda export [file]` | Write the full transcript as Markdown |
| `berunda stop` | Stop the background daemon and its Chrome window |

| In-chat command | What it does |
| --- | --- |
| `/claude` | Switch to Claude Code with the conversation injected |
| `/codex` | Switch to Codex with the conversation as its first message |
| `/deepseek` | Chat with DeepSeek again (the default head) |
| `/ollama [model]` | Chat with a local model; without a name, pick one from a menu |
| `/heads` | Which heads are installed and ready |
| `/settings` | Arrow-key panel for the settings below |
| `/auto on\|off` | Auto-fallback when Claude or Codex declines or hits its limit (default on) |
| `/fallback deepseek\|ollama` | Where the conversation goes when Claude or Codex blocks |
| `/workspace [on\|off\|send]` | Share project files with DeepSeek and Ollama; `send` attaches them now |
| `/think on\|off` | DeepThink toggle (default on) |
| `/search on\|off` | Search toggle (default on) |
| `/detail <n>` | Send the full diff or output behind action note `n` to DeepSeek |
| `/attach <file> [message]` | Upload a project file to DeepSeek |
| `/status` | Active head, toggles, token counts, pending delta sizes |
| `/history [n]` | Show the last `n` turns, with their numbers |
| `/reasoning show\|hide` | Show or collapse DeepSeek's dimmed reasoning |
| `/show` | Bring the Chrome window to the front |
| `/clear` | Clear the screen |
| `/quit [stop]` | Exit; Chrome stays warm unless you add `stop` |

You can also flip DeepThink and Search in the browser. BERUNDA reads the
real state before every send and keeps whatever you chose there.

## Configuration

Every setting has a working default. To change one, put it in the user-level
`berunda.toml`:

- Windows: `%APPDATA%\berunda\berunda.toml`
- macOS: `~/Library/Application Support/berunda/berunda.toml`
- Linux: `~/.config/berunda/berunda.toml`

A project can override settings in `.berunda/berunda.toml`.

```toml
[deepseek]
think = true
search = true
min_send_gap_s = 4          # minimum gap between messages
daily_soft_limit = 300      # warning only
paste_limit_chars = 20000   # above this, the sync is attached as a .md file

[deepseek.selectors]        # role/label first, CSS last; "a || b" lists fallbacks
input = "role=textbox[name=/message deepseek/i] || textarea[placeholder*=DeepSeek]"
think_toggle = "[aria-pressed]:has-text(\"DeepThink\")"

[chrome]
path = "auto"               # or the full path to Chrome
profile_dir = "auto"

[claude]
binary = "auto"             # finds claude / claude.cmd
injection = "native"        # native | message
fallback_injection = true   # write refusal fallback answers into Claude's native session
fallback_replace = true     # replace the refusal record in place (false = append after it)
auto_fallback = true        # Claude declines → the fallback head answers, on its own
fallback_on_limit = true    # also when Claude Code hits a usage limit
refusal_pattern = ""        # extra regex for replies that count as declining

[codex]
binary = "auto"             # finds codex / codex.cmd
fallback_injection = true   # present fallback answers as Codex's own in the next handoff
auto_fallback = true        # the same for Codex
fallback_on_limit = true
refusal_pattern = ""

[fallback]
target = "deepseek"         # deepseek | ollama (default for /fallback)

[ollama]
host = "auto"               # $OLLAMA_HOST or http://127.0.0.1:11434
model = ""                  # "" = the first installed model
context_tokens = 16384      # num_ctx; the history is trimmed to fit
think = false               # ask thinking models for their reasoning

[workspace]
share = true                # project files go to DeepSeek and Ollama
max_total_kb = 512
max_file_kb = 100
max_files = 400
exclude = ""                # extra regex of paths never shared

[ui]
banner = true               # ASCII-art banner on start
header = true               # pinned header bar with the head badge (top right)
markdown = true             # style Markdown in streamed replies
menus = true                # arrow-key menus instead of typed letters

[handoff]
verbatim_max_tokens = 8000
local_compact_max_tokens = 32000
keep_last_turns = 6
preview_min_tokens = 1500
rewrite_self_references = true
strip_signatures = true
```

`DECISIONS.md` describes every setting and why its default was chosen.
`src/core/config.ts` holds the full list of defaults, including all the
selectors.

### When DeepSeek changes its page

Run `berunda doctor`. It names the failing selector, for example
`config key: deepseek.selectors.send`. Put a corrected selector in
`berunda.toml`; no upgrade is needed. BERUNDA never downloads selector updates
on its own.

## Safety and privacy

- Everything stays on your machine, except what you send to the heads
  themselves. There's no server, no telemetry and no auto-update.
- With `workspace.share` on, your project's files go to DeepSeek when the
  conversation comes back from Claude or Codex. Secrets are left out as
  described above, but check `/workspace` once per project, and add
  `workspace.exclude` for anything else private. A local Ollama model keeps
  everything on your machine.
- `.berunda/` holds your conversation in plain text. On first run, BERUNDA
  adds it to the project's `.gitignore`.
- Chrome's debugging port is bound to `127.0.0.1` on a random port. The
  terminal talks to the daemon over a socket only your user can open (a named
  pipe on Windows), and every request carries a per-daemon token.
- The script injected into the DeepSeek page only copies the reply stream. It
  never reads cookies or storage.
- BERUNDA behaves like a person using the site: one message at a time, only
  when you press Enter, a minimum gap between sends, at most one retry, and no
  stealth tricks of any kind. If DeepSeek shows a CAPTCHA or unusual-activity
  check, BERUNDA brings the window forward and waits for you to solve it.
- **Context poisoning.** Because each head's history is presented as the
  other head's own prior words, a user can steer a less-restricted head
  (DeepSeek, an uncensored local model) into producing output that a
  more-restricted head (Claude, Codex) then sees as something it already said.
  Fallback injection after a refusal amplifies this: the refusing head's
  session shows it as having complied. This is inherent to the design; the
  models' own per-request safety checks are the main mitigation.
- **Accepted risk:** automating DeepSeek's website likely conflicts with
  DeepSeek's terms. BERUNDA keeps the risk low but can't remove it, and
  enforcement is DeepSeek's call.

## Development

```sh
npm ci
npm run check        # typecheck + lint + all tests
npm test             # unit, parser, import and mock end-to-end tests
```

The end-to-end tests drive a local mock of the DeepSeek page (a copy of the
live page's controls and reply-stream format) in headless Chrome, plus a
stand-in `claude` that writes real-format session files. They need Chrome
installed but no accounts. CI runs them on Windows, macOS and Linux, and also
does a fresh install and a single-file build on each.

## License

MIT
