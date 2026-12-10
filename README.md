# BERUNDA

One long-running chat that moves between **DeepSeek** (your DeepSeek web
account, in a real Chrome window) and **Claude** (Claude Code on your Claude
subscription) without losing context. There are no API keys and no
pay-as-you-go billing.

The name comes from the Gandaberunda, the two-headed bird of Hindu mythology.
DeepSeek and Claude are the two heads, and the shared transcript is the body.

```
[deepseek · think · search] > let's design the rate limiter for auth.py
…DeepSeek replies, streaming…
[deepseek · think · search] > /claude
→ Claude Code opens in this terminal, already holding the whole conversation.
  Claude edits files and runs commands as usual. Exit Claude to come back.
← back to DeepSeek. Imported 4 turns and 3 action notes from Claude.
[deepseek · think · search] > what did you just change?
```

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
- **The real page, the real binary.** BERUNDA drives chat.deepseek.com in your
  installed Chrome with a dedicated profile, and never calls DeepSeek's API
  itself. On the Claude side it only ever launches the official `claude`
  binary, interactively, and never touches Claude's credentials.

## Requirements

- **Google Chrome**, installed normally
- **Claude Code**, installed and signed in (`claude` works in a terminal)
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
| `/deepseek` | Switch back (also happens automatically when Claude exits) |
| `/think on\|off` | DeepThink toggle (default on) |
| `/search on\|off` | Search toggle (default on) |
| `/detail <n>` | Send the full diff or output behind action note `n` to DeepSeek |
| `/attach <file> [message]` | Upload a project file to DeepSeek |
| `/status` | Active head, toggles, token counts, pending delta sizes |
| `/history [n]` | Show the last `n` turns, with their numbers |
| `/reasoning show\|hide` | Show or collapse DeepSeek's dimmed reasoning |
| `/show` | Bring the Chrome window to the front |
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

[handoff]
verbatim_max_tokens = 8000
local_compact_max_tokens = 32000
keep_last_turns = 6
preview_min_tokens = 1500
rewrite_self_references = true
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

- Everything stays on your machine. There's no server, no telemetry and no
  auto-update.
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
