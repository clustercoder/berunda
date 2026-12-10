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
