# BERUNDA spec

Dec 10, 2026 · Mantek Singh Burn

> In this spec, "you" means the end user of BERUNDA.

## Overview

BERUNDA is a cross-platform terminal tool that lets one long-running chat move between DeepSeek (cloud, signed in with a DeepSeek web account) and Claude (Claude Code, signed in with a Claude subscription) without losing any context. No API keys and no pay-as-you-go billing are involved.

The name comes from the Gandaberunda, the two-headed bird of Hindu mythology: two heads, one body. DeepSeek and Claude are the two heads. The shared transcript is the body.

**Typical session:** you chat with DeepSeek in your project terminal for hours. You type `/claude` and Claude Code opens in the same terminal, already holding the whole conversation as if it had been there from the start. When you exit Claude, DeepSeek picks up everything Claude said and did. You can switch back and forth as often as you like.

**Command name:** `berunda`.

## Core principle: one creature, one memory

Whichever model is speaking must believe it has been in this chat the entire time, and that the whole conversation has been with it alone. Every design choice below serves this rule.

- **Claude: native continuity.** DeepSeek's replies are written into the Claude Code session file as Claude's own earlier replies, and then the session is resumed. Claude sees no handoff message. Its history simply contains those turns.
- **DeepSeek: the closest the website allows.** A DeepSeek web chat can't take inserted past replies, so new context arrives as a sync message. That message presents Claude's replies and actions as DeepSeek's own ("You said…", "You edited `auth.py`") and asks it to continue without remarking on the sync.
- **Self-reference rewriting.** Carried-over text that names its author ("As DeepSeek, I…", "I'm Claude…") is rewritten to neutral wording before it reaches the other model.
- **Hidden plumbing.** Summary requests, sync instructions and tool notes are never shown to the target model as conversation turns.
- **Truthful identity.** If you ask a model directly who it is, it answers truthfully. Rewriting applies only to carried-over text.

Limit: the DeepSeek side relies on an instruction, not a rewrite of its history, so DeepSeek may occasionally refer to the sync.

## Scope and boundaries

**In scope**

- DeepSeek cloud through your own DeepSeek web account, driven in a real Chrome window
- Claude through the official Claude Code CLI on your own subscription login
- One shared conversation that moves between them in either direction, any number of times
- Windows (native, no WSL), macOS and Linux

**Out of scope**

- **API keys** for either provider. No pay-as-you-go billing.
- **Third-party Claude login.** BERUNDA never holds or reuses your Claude credentials. Anthropic only permits subscription OAuth in Claude Code and Claude.ai, and enforces that, so BERUNDA only launches the official `claude` binary.
- **Calling DeepSeek's private web API directly.** All traffic comes from the real DeepSeek page running in Chrome.
- **Detection evasion.** No fingerprint spoofing, stealth plugins, automatic CAPTCHA solving or disguised traffic. If DeepSeek shows a check, BERUNDA brings the window forward and you solve it.
- **Background or batch use.** No unattended messages, no parallel chats, no scheduled prompts.
- **Other providers** in v1. The design leaves room for more "heads" later.

**Accepted risk:** driving DeepSeek's website with automation likely conflicts with DeepSeek's terms. BERUNDA keeps that risk low by behaving like a person using the site, but it can't remove it.

## Architecture

The shared transcript sits between the two heads, and the handoff engine moves only missing turns across.

```mermaid
flowchart TB
    CLI["berunda CLI<br/>Your prompt and live replies<br/>Slash commands"]

    subgraph DS["DeepSeek head"]
        PAGE["chat.deepseek.com<br/>Login, tokens, PoW<br/>by the page's code"]
        DAEMON["Daemon + Chrome<br/>Dedicated profile,<br/>page kept warm"]
    end

    subgraph CORE["Core (local)"]
        TX["Shared transcript<br/>.berunda/session.jsonl<br/>Append-only, seen_by per turn"]
        ENG["Handoff engine<br/>Delta, strip, rewrite, dedupe<br/>Tiered compaction, summaries<br/>Cost preview before switching"]
    end

    subgraph CL["Claude head"]
        CC["Claude Code CLI<br/>Official binary,<br/>your normal login"]
        SF["Session file<br/>Delta written as<br/>Claude's own turns"]
    end

    CLI -- "your turns" --> TX
    CLI -- "/claude hands over the terminal" --> CC
    TX -- "reads deltas" --> ENG
    DAEMON -- "drives" --> PAGE
    ENG <-- "send / stream" --> DAEMON
    ENG <-- "inject / import" --> SF
    SF -- "--resume" --> CC
```

On the DeepSeek side, the daemon drives the real page in Chrome. On the Claude side, the engine writes the delta into Claude Code's session file, and `/claude` hands your terminal to the official CLI, which resumes that session. When Claude exits, its new turns are imported back into the transcript.

## Shared transcript

The conversation is stored once, in the project folder, as an append-only log that neither provider owns. Everything else (deltas, handoffs, imports) is computed from it.

**Files in `.berunda/` (inside the project)**

| File | Purpose |
| --- | --- |
| `session.jsonl` | Append-only turn log, one JSON record per line |
| `state.json` | Active head, DeepSeek chat URL, Claude session ID, read offsets, toggle state |
| `handoffs/` | Generated sync files for large handoffs (kept for audit) |
| `berunda.toml` | Optional project-level config overrides |

**Turn record fields**

| Field | Meaning |
| --- | --- |
| `id` | Monotonic turn number |
| `role` | `user`, `assistant` or `action` (a tool note) |
| `head` | Which model produced it: `deepseek` or `claude` (for `assistant` and `action`) |
| `text` | Final visible text, with reasoning removed |
| `action` | For tool notes: kind (edit, run, read), target, short result such as `+12 −3` or `exit 1` |
| `detail_ref` | Pointer to the full diff or output kept on disk, sent only on `/detail` |
| `seen_by` | Which heads already hold this turn in their own session |
| `tokens` | Estimated token count, cached for budgeting |
| `ts` | Timestamp |

**Why `seen_by` matters:** a delta for a head is every turn that head hasn't seen. After a handoff lands, those turns are marked as seen, so nothing is ever sent twice.

DeepSeek's reasoning text is kept separately for display only and is never part of a handoff.

The log is never rewritten in place. A crash mid-write loses at most the last incomplete line, which is detected and dropped on the next start.

## DeepSeek head

BERUNDA drives the real chat.deepseek.com page in Chrome and never calls DeepSeek's private API itself. The page's own code handles login, tokens and DeepSeek's anti-bot puzzle, so changes there don't break BERUNDA.

**Browser setup**

- BERUNDA starts your installed Chrome as a normal visible window with a dedicated profile folder (separate from your everyday profile), then attaches Playwright to it through Chrome's debugging port.
- First run: `berunda login` opens the window and you sign in by hand. The profile keeps you signed in after that.
- A small background process (the *daemon*) keeps Chrome and the page warm between messages, so sends don't wait for a browser start. The window can be minimized.
- One DeepSeek chat thread per BERUNDA session. Its URL is saved in `state.json` and reopened on resume.

**Sending a message**

1. Check the session is still signed in and no challenge is showing. If one is, bring the window forward and wait.
2. Read the real DeepThink and Search toggle states from the page and correct them if they differ from the desired state.
3. Put the text into the message box the way a paste would, then press Send.
4. For handoffs over the paste limit, attach a `.md` file through the page's upload control instead.

**Reading the reply**

- **Primary:** a small script injected into the page copies the reply stream as it arrives and forwards each chunk to the terminal. The format parser is tolerant: it reads answer text and reasoning text separately and ignores fields it doesn't recognize.
- **Fallback:** if the stream can't be parsed, BERUNDA reads the finished reply from the page text.
- Reasoning is shown dimmed in the terminal and can be collapsed. It is never stored in the handoff log.

**DeepThink and Search**

- Both are **on by default**.
- From the terminal: `/think on|off` and `/search on|off`.
- In the browser: click the toggles as usual. BERUNDA reads the real state before every send, so the terminal and browser never disagree. A browser change is adopted as the new desired state.
- The current state is always shown in the prompt: `[deepseek · think · search] >`.

## Claude head

BERUNDA uses the official Claude Code CLI as Claude's head, run interactively on your normal subscription login. BERUNDA never touches Claude credentials.

**Switching to Claude (`/claude`)**

1. Work out the delta: every turn Claude hasn't seen.
2. **Native injection (primary):** write those turns into the Claude Code session file as ordinary past turns, with DeepSeek's replies recorded as Claude's own assistant replies. The first switch creates the session with a pre-chosen ID (`--session-id`). Later switches append to it.
3. Start `claude --resume <id>` in the same terminal, handing it full control of the keyboard and screen.
4. You talk to Claude normally. It can edit files and run commands as usual.
5. When you exit Claude, control returns to BERUNDA, which imports what happened.

**Fallback (message handoff):** if the session file format isn't recognized (for example after a Claude Code update changes it), BERUNDA starts Claude with the delta as its first message instead. `berunda doctor` reports which mode is active.

**Importing Claude's turns**

- BERUNDA remembers how far it has read in the session file and reads only the new bytes.
- Chat text from you and from Claude becomes ordinary turns.
- Claude's tool calls become short action notes: `Edited src/auth.py (+12 −3)`, `Ran npm test → exit 1`, `Read 4 files: …`. Full diffs and outputs are kept on disk behind `detail_ref`.
- Claude's thinking blocks are never imported.

**Risk:** the session file format is undocumented and can change between Claude Code versions. BERUNDA checks the format version on every switch and drops to the fallback rather than writing a file it doesn't fully understand.

**Refusal fallback:** after Claude refuses and DeepSeek or Ollama answers, BERUNDA appends that answer after the intact refusal record as a Claude assistant reply in the recognized native session (`claude.fallback_injection = true` by default). The saved read offset advances past the appended record, and the answer is marked seen by Claude only after the append succeeds. If injection is disabled, Claude is in message mode, the session file is missing, or format detection rejects it, the answer is carried as a user note with `ASIDE_INTRO`. The watcher remains active on every resume, so each later refusal can receive its own fallback answer. Codex continues to receive the answer as a user note.

## Handoff engine

Every switch sends only what the target head hasn't seen, made as small as possible locally before any model is involved.

**Pipeline, in order**

1. **Select the delta.** Take the turns whose `seen_by` lacks the target head.
2. **Strip.** Remove reasoning, tool outputs, repeated boilerplate and empty turns.
3. **Rewrite self-references.** Neutralize lines where a model names itself.
4. **Convert actions.** Turn tool calls into one-line notes, phrased in the target's own voice when the target is DeepSeek ("You edited…").
5. **Deduplicate code.** A long code block the target already saw earlier becomes a reference: "same as the code in turn 14".
6. **Measure.** Estimate tokens and pick a tier (below).
7. **Preview.** Show `handoff → claude: ~2.1k tokens (compacted from 9.4k)` with options full, compact or cancel. Below a small size the preview is skipped.
8. **Deliver.** Inject into the Claude session file, or send to DeepSeek as a sync message or uploaded file.
9. **Mark seen.** Update `seen_by` only after delivery succeeds.

**Size tiers** (all three limits are settings)

| Delta size | Treatment | Cost |
| --- | --- | --- |
| Under ~8k tokens | Sent word for word | None |
| ~8k to ~32k tokens | Compacted locally: older turns trimmed to their substance, latest turns kept word for word | None |
| Over ~32k tokens | Source model writes a first-person summary ("we decided X, I changed Y"), plus the last few turns word for word | One extra message on the source head |

**Source-model summaries**

- Claude as source: the summary is produced in a forked copy of the session, so the request never appears in the main Claude history.
- DeepSeek as source: the request is sent in the same web thread, so it stays visible in DeepSeek's own history. It is never shown to Claude.
- The summary request is never logged as a conversation turn in `session.jsonl`.

**DeepSeek sync message shape**

A short header asking DeepSeek to treat what follows as its own earlier turns and continue seamlessly without mentioning the sync, then the turns labelled "Me:" (you) and "You:" (the assistant, i.e. DeepSeek), with action notes inline. Large syncs go as an attached `.md` file with a one-line message.

## Terminal UX and commands

`berunda` in a project folder opens a chat prompt with DeepSeek active. Plain text goes to the active head; lines starting with `/` are commands.

**Prompt:** `[deepseek · think · search] >`. Replies stream as they are generated, with DeepSeek's reasoning dimmed above the answer.

**Shell commands**

| Command | What it does |
| --- | --- |
| `berunda` | Start or resume the session for this folder |
| `berunda login` | Open Chrome to sign in to DeepSeek |
| `berunda doctor` | Check every component and report what's broken |
| `berunda new` | Start a fresh session in this folder |
| `berunda export [file]` | Write the full transcript as Markdown |

**In-chat commands**

| Command | What it does |
| --- | --- |
| `/claude` | Switch to Claude Code with the delta injected |
| `/deepseek` | Switch back (also happens automatically when Claude exits) |
| `/think on\|off` | DeepThink toggle (default on) |
| `/search on\|off` | Search toggle (default on) |
| `/detail <n>` | Send the full diff or output behind action note n to the active head |
| `/attach <file>` | Upload a project file to DeepSeek |
| `/status` | Active head, toggles, token counts, pending delta size |
| `/history [n]` | Show the last n turns |
| `/show` | Bring the Chrome window to the front |
| `/quit` | Exit (the daemon keeps Chrome warm unless told to stop) |

## Reliability: minimizing breakage

BERUNDA touches as little of either provider as possible, and each place it does touch has a backup and a test.

| Breakage source | Mitigation |
| --- | --- |
| DeepSeek changes login, tokens or anti-bot puzzle | Not BERUNDA's concern: the page's own code handles all of it |
| DeepSeek changes page layout | Only a few selectors are used (message box, send, toggles, upload, reply area). They live in a config file, found by role and label first and by CSS only as a last resort. A fix is a one-line config change |
| DeepSeek changes its reply stream format | Tolerant parser that ignores unknown fields, with page-text fallback |
| Claude Code changes its session file format | Format check before every write; automatic fallback to message handoff |
| Claude Code changes CLI flags | Flags used are few (`--session-id`, `--resume`, fork for summaries) and checked by `doctor` |
| Chrome or daemon crashes | Daemon restarts Chrome with the same profile and reopens the saved chat URL |
| BERUNDA crashes mid-handoff | `seen_by` is updated only after delivery, so the next run redoes the handoff instead of losing it |
| Selector update needed urgently | Remote-free: no auto-update or downloaded selector packs. You edit `berunda.toml` or upgrade the package |

**Failing loudly:** when any step fails, BERUNDA stops, names the failing component and its config key, and never sends a half-built message.

## Account safety: minimizing flag risk

Risk is kept low by having BERUNDA behave like what it is — you using each service the normal way — not by hiding anything.

**Claude**

- Only the official `claude` binary talks to Anthropic, on your own login, used interactively.
- BERUNDA never reads, copies or reuses Claude credentials or tokens.
- Usage is ordinary individual use; there is no unattended or batch traffic.

**DeepSeek**

- Real installed Chrome, visible window (it can be minimized), dedicated persistent profile, signed in by you.
- All requests come from DeepSeek's own page code; nothing is sent to DeepSeek's API directly.
- One message at a time, sent only when you press Enter. No background polling, no parallel chats, no prompt queues.
- A minimum gap between sends (default a few seconds) and no automatic retry storms: at most one retry after a wait, then BERUNDA stops and tells you.
- A soft daily message count warning, set to what a heavy human user would reach.
- If DeepSeek shows a challenge, CAPTCHA or unusual-activity notice, BERUNDA pauses, brings the window forward and waits for you.

BERUNDA can lower the risk but can't remove it. Automating DeepSeek's website likely conflicts with its terms, and enforcement is entirely DeepSeek's call.

## Performance and token economics

BERUNDA costs nothing pay-as-you-go: DeepSeek's website is free and Claude draws from your existing subscription. The optimizations protect your Claude usage limits and keep DeepSeek within its context window in long sessions.

**Tokens: never re-send what a head already holds**

- **Native session continuity.** DeepSeek stays in one web thread; Claude resumes one Claude Code session. History already inside a head's own session is never sent again.
- **Delta handoffs.** Only turns missing from the target are sent (`seen_by`).
- **Local compaction first.** Stripping, self-reference rewriting, action notes and code dedupe all run locally at zero token cost.
- **Tiered summaries.** A model summary is used only above the top threshold, and costs one message on the source head.
- **No reasoning in handoffs.** DeepSeek's reasoning and Claude's thinking never cross over.
- **Details on demand.** Diffs and command outputs travel only through `/detail`.
- **Cost preview** before every non-trivial switch.

**Speed: everything around the model is instant**

- **Warm daemon.** Chrome and the DeepSeek page stay open between messages; switching back to DeepSeek has no browser start.
- **Live streaming.** Reply chunks print as they arrive.
- **Pre-built handoffs.** The next delta for the other head is prepared in the background while you chat, so a switch only delivers.
- **Incremental reads.** Claude's session file is read from a saved byte offset; only new lines are parsed.
- **Cached token counts** per turn, so budgeting never re-scans the log.
- **Append-only log.** Writes are a single line append, no rewrites.

Response time itself is set by DeepSeek and Claude generating text; BERUNDA's own work on each turn takes milliseconds.

## Tech stack

BERUNDA is written in **TypeScript on Node**, with strict typing. The deciding factor is breakage resistance: browser automation quality matters more here than raw execution speed.

| Criterion | Rust | TypeScript | Python |
| --- | --- | --- | --- |
| Browser automation (breakage) | Community library, less mature | Playwright, first-class | Playwright, official |
| Fixing site changes quickly | Slow edit-build cycle | Fastest | Fast |
| Code injected into the DeepSeek page | Separate language (JS) | Same language | Separate language (JS) |
| Fit with Claude Code files and process handling | Fine | Same ecosystem | Fine |
| Windows, macOS, Linux without WSL | Excellent | Excellent | Good |
| Single-file install | Native | Possible (Bun or Node single-executable build) | Bulky and fragile |
| Speed users notice | Same in practice | Same in practice | Same in practice |

Rust's speed and memory advantages don't show here because model generation dominates every wait, and its memory safety guards against bugs that garbage-collected languages don't have.

**Dependencies (kept minimal, versions pinned, lockfile committed, install scripts disabled)**

- `playwright-core` to attach to the user's own Chrome (no bundled browser download)
- A cross-platform process launcher so `claude` starts correctly on Windows (`claude.cmd`) as well as macOS and Linux
- A terminal UI library for the prompt and streaming output
- A TOML parser for config

**Distribution**

- `npm install -g berunda` (name confirmed free on npm)
- Optional single-file binaries per OS. Whether Bun's or Node's single-executable build handles Playwright cleanly is verified during the build, not assumed.

**Requirements on the user's machine:** Google Chrome, Claude Code (signed in), and Node (unless using a single-file binary).

## Configuration

One TOML file in the user's config folder holds defaults; an optional `.berunda/berunda.toml` in a project overrides them. Every value below has a working default, so no config is needed to start.

```toml
[deepseek]
think = true            # DeepThink on by default
search = true           # Search on by default
min_send_gap_s = 4
daily_soft_limit = 300  # warning only
paste_limit_chars = 20000  # above this, attach a file

[deepseek.selectors]   # role/label first, CSS last; edit here when the site changes
input = "role=textbox"
send = "role=button[name=/send/i]"
think_toggle = "role=button[name=/deepthink/i]"
search_toggle = "role=button[name=/search/i]"
upload = "input[type=file]"

[chrome]
path = "auto"           # find installed Chrome per OS
profile_dir = "auto"    # dedicated BERUNDA profile

[claude]
binary = "auto"         # finds claude / claude.cmd
injection = "native"    # native | message

[handoff]
verbatim_max_tokens = 8000
local_compact_max_tokens = 32000
keep_last_turns = 6
preview_min_tokens = 1500
rewrite_self_references = true
```

The selector values above are placeholders; real ones are set during the build against the live site.

## Security and privacy

Everything stays on your machine; BERUNDA has no server, no telemetry and no auto-update.

- **Credentials.** BERUNDA stores no passwords or tokens. DeepSeek's session lives in the dedicated Chrome profile; Claude's lives with Claude Code.
- **Chrome debugging port.** Bound to `127.0.0.1` only, on a random port chosen at start, so other machines on your network can't reach it.
- **Daemon control.** The terminal talks to the daemon over a local socket (named pipe on Windows) readable only by your user account.
- **Transcript.** `.berunda/` holds your full conversation in plain text. BERUNDA adds it to the project's `.gitignore` on first run so it isn't committed by accident.
- **Injected page script.** It only reads the reply stream and the toggle states; it never reads cookies or storage.
- **Supply chain.** Few dependencies, pinned versions, lockfile, install scripts disabled, and `npm audit` in CI.

## Testing and `berunda doctor`

**`berunda doctor`** checks each component in order and stops at the first failure with the config key to fix.

| Check | Pass condition |
| --- | --- |
| Chrome | Installed Chrome found and starts with the BERUNDA profile |
| DeepSeek session | Page loads signed in, no challenge showing |
| Selectors | Message box, send, both toggles and upload control all found |
| Toggles | Each toggle can be read and flipped, then restored |
| Stream capture | A test chunk passes through the injected script (no message sent) |
| Claude Code | `claude` found, version recorded, signed in |
| Session format | Known session file format, native injection available |
| Project | `.berunda/` writable and git-ignored |

The doctor never sends a real message to either model unless run with `--live`, which sends one short test prompt to each.

**Automated tests (no accounts needed)**

- Unit tests for the handoff pipeline: delta selection, stripping, self-reference rewriting, code dedupe, tiering, `seen_by` updates.
- Stream parser tests against recorded reply-stream samples, including unknown fields.
- Claude import tests against sample session files, including tool calls, thinking blocks and partial final lines.
- End-to-end tests against a local mock DeepSeek page that mimics the real one's controls and stream.
- CI runs on Windows, macOS and Linux.

## Risks and open questions

| Risk | Likelihood | Impact | Response |
| --- | --- | --- | --- |
| DeepSeek flags or restricts the account | Low to medium | Lose DeepSeek web access | Human-paced behaviour, visible real Chrome, no evasion; accept residual risk |
| DeepSeek redesigns the chat page | Medium, recurring | DeepSeek head stops until selectors are updated | Config-based selectors, doctor pinpoints the failure |
| Claude Code changes its session file format | Medium | Native injection unavailable | Automatic fallback to message handoff |
| DeepSeek ignores the sync instruction and mentions the handoff | Low | Breaks continuity for one reply | Tune the sync header; nothing more is possible on the web side |
| Very long sessions exceed DeepSeek's context window | Medium in multi-hour chats | DeepSeek forgets early turns | Summaries above the top tier; `berunda new` with a seeded summary |
| Anthropic tightens rules on scripting Claude Code | Low | Native injection or resume may need changes | BERUNDA only uses documented CLI flags and interactive use |

**Open questions to settle during the build**

- [ ] Exact DeepSeek selectors and reply-stream format (needs the live site)
- [ ] Whether a single-file binary bundles Playwright cleanly on all three OSes
- [ ] Sync header wording that DeepSeek follows most reliably
- [ ] Default minimum send gap and daily soft limit values

## Build milestones

Each milestone ends with a gate that must pass before the next starts.

1. **Core and transcript.** Project scaffold, config loading, append-only log, `seen_by`, token estimates.
   - Gate: unit tests pass on Windows, macOS and Linux.
2. **Handoff engine.** Delta selection, stripping, self-reference rewriting, action notes, code dedupe, tiers, preview.
   - Gate: pipeline tests pass on recorded sample conversations.
3. **DeepSeek head.** Chrome launch and attach, daemon, login flow, send, stream capture, toggles, upload, challenge pause.
   - Gate: mock-page end-to-end tests pass, then `berunda doctor --live` passes against the real site on your machine.
4. **Claude head.** Launch and hand back the terminal, native session injection, fallback mode, incremental import, action notes, forked summaries.
   - Gate: a full round trip DeepSeek → Claude → DeepSeek with Claude editing a file, and both heads answering a question about an early turn correctly.
5. **Polish and release.** Terminal UI, `/detail`, `/attach`, export, docs, packaging, optional single-file binaries.
   - Gate: fresh install and first session on all three OSes.
