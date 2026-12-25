import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "cross-spawn";
import type { Config } from "../core/config.js";
import { BerundaError, errorMessage } from "../core/errors.js";
import type { ProjectPaths } from "../core/project.js";
import type { State } from "../core/state.js";
import type { Transcript, Turn } from "../core/transcript.js";
import { renderClaudeFallbackPrompt, renderClaudeMessages } from "../handoff/render.js";
import type { Item } from "../handoff/pipeline.js";
import { claudeVersion, findClaude } from "./binary.js";
import { importSession, isPlumbing, type ImportedTurn } from "./import.js";
import { ClaudeWatcher, type Block, type SessionWatcher } from "./refusal.js";
import { claudeHome, realCwd, detectFormat, findSessionFile, injectMessages, isFallbackInjected, isObj, majorOf, KNOWN_MAJOR, newestSessionSample, projectKey, readTail, replaceRefusal, sessionPath } from "./session.js";

export type InjectionMode = "native" | "message";

export interface ModeDecision {
  mode: InjectionMode;
  reason: string;
}

/** Positional prompts longer than this go through a file (Windows' cmd.exe line limit is 8191). */
const MAX_ARG_PROMPT = 6000;

export interface LaunchResult {
  code: number;
  imported: Turn[];
  durationMs: number;
  /** Set when Claude blocked a request and BERUNDA closed it to fall back. */
  block?: Block & { promptTurnId: number | null };
}

export type { FallbackInjectionResult } from "../core/fallback-inject.js";
import type { FallbackInjectionResult } from "../core/fallback-inject.js";

/** Undo terminal modes an interactive program may leave on when it is stopped from outside. */
export function restoreTerminal(): void {
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {
      // not a raw-capable stream
    }
  }
  if (process.stdout.isTTY) {
    // reset colours, show cursor, bracketed paste off, mouse reporting off, pop the kitty keyboard mode
    process.stdout.write("\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[<u\r\n");
  }
}

/** Stop a child and everything it started (a .cmd shim on Windows runs claude under cmd.exe). */
function stopTree(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  child.kill("SIGTERM");
  const hard = setTimeout(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  }, 3000);
  hard.unref();
}

/** True when the binary is a Windows batch shim, which runs through cmd.exe (no line breaks in arguments). */
export function isBatchShim(bin: string): boolean {
  return /\.(cmd|bat)$/i.test(bin);
}

/**
 * Run the official claude binary in this terminal, handing it the keyboard and
 * screen. It runs in the resolved project path, the same one BERUNDA uses to
 * find its session file.
 */
export function runClaude(bin: string, args: string[], cwd: string, signal?: AbortSignal): Promise<number> {
  return runInteractive(bin, args, cwd, { component: "claude-binary", configKey: "claude.binary", ...(signal ? { signal } : {}) });
}

/**
 * Run an interactive program (claude, codex) in this terminal. When `signal`
 * aborts, the program is stopped and the terminal restored.
 */
export function runInteractive(bin: string, args: string[], cwd: string, opts: { component: "claude-binary" | "codex-binary"; configKey: string; signal?: AbortSignal }): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: realCwd(cwd), stdio: "inherit" });
    let stopped = false;
    const onAbort = (): void => {
      stopped = true;
      stopTree(child);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    // Ctrl+C belongs to the program while it runs.
    const ignore = (): void => undefined;
    process.on("SIGINT", ignore);
    const done = (): void => {
      process.off("SIGINT", ignore);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (err) => {
      done();
      reject(new BerundaError(opts.component, `Cannot start ${bin}: ${err.message}`, opts.configKey));
    });
    child.on("exit", (code, sig) => {
      done();
      if (stopped) restoreTerminal();
      resolve(code ?? (sig ? 130 : 0));
    });
  });
}

/**
 * Run a head's program while a watcher follows its session file. When the
 * watcher reports a block, the program is closed (after a moment for it to
 * finish writing) and the block returned.
 */
export async function runWithWatcher(
  bin: string,
  args: string[],
  cwd: string,
  opts: { component: "claude-binary" | "codex-binary"; configKey: string },
  makeWatcher: ((onBlock: (b: Block) => void) => SessionWatcher) | null,
): Promise<{ code: number; block: Block | null }> {
  if (!makeWatcher) return { code: await runInteractive(bin, args, cwd, opts), block: null };
  const ctl = new AbortController();
  let block: Block | null = null;
  const watcher = makeWatcher((b) => {
    block = b;
    setTimeout(() => ctl.abort(), 600).unref();
  });
  watcher.start();
  try {
    const code = await runInteractive(bin, args, cwd, { ...opts, signal: ctl.signal });
    return { code, block };
  } finally {
    watcher.stop();
  }
}

/** Flag the assistant replies after a blocked request as a refusal (in place). */
export function flagRefusal(turns: { role: string; text: string; refusal?: boolean }[], block: Block | undefined, same: (a: string, b: string) => boolean = (a, b) => a === b): void {
  if (block?.kind !== "refusal") return;
  let last = -1;
  turns.forEach((t, i) => {
    if (t.role === "user" && same(t.text, block.prompt)) last = i;
  });
  if (last !== -1) for (const t of turns.slice(last + 1)) if (t.role === "assistant") t.refusal = true;
}

function gitBranch(cwd: string): string | undefined {
  try {
    const head = fs.readFileSync(path.join(cwd, ".git", "HEAD"), "utf8").trim();
    const m = /^ref: refs\/heads\/(.+)$/.exec(head);
    return m?.[1];
  } catch {
    return undefined;
  }
}

export class ClaudeHead {
  private bin: string | null = null;
  private version: string | null = null;

  constructor(
    private readonly cfg: Config,
    private readonly paths: ProjectPaths,
    private readonly state: State,
    private readonly saveState: () => void,
    private readonly transcript: Transcript,
  ) {}

  binary(): string {
    this.bin ??= findClaude(this.cfg.claude.binary);
    return this.bin;
  }

  claudeVersion(): string {
    this.version ??= claudeVersion(this.binary());
    return this.version;
  }

  private sessionFile(): string | null {
    const id = this.state.claude_session_id;
    if (!id) return null;
    return findSessionFile(this.paths.root, id) ?? sessionPath(this.paths.root, id);
  }

  /**
   * Write a refusal fallback answer into Claude's native session as its own
   * assistant reply. In replace mode (default) the refusal record is overwritten;
   * in append mode a new record is added after it.
   */
  injectFallbackReply(answer: string, source: "deepseek" | "ollama" = "deepseek"): FallbackInjectionResult {
    if (!this.cfg.claude.fallback_injection) return { injected: false, reason: "claude.fallback_injection is off" };
    if (this.cfg.claude.injection === "message" || this.state.claude_mode !== "native") {
      return { injected: false, reason: 'Claude is using message handoff (claude.injection = "message")' };
    }
    const file = this.sessionFile();
    if (!file || !fs.existsSync(file)) return { injected: false, reason: "Claude session file is unavailable" };
    const tail = readTail(file);
    const report = detectFormat(tail);
    if (!report.known) return { injected: false, reason: `session format not recognized: ${report.reason}` };
    // Idempotency: the last assistant record is already marked.
    if (isFallbackInjected(tail)) return { injected: true };
    try {
      if (this.cfg.claude.fallback_replace) {
        const result = replaceRefusal({ file, answer, source });
        this.state.claude_read_offset = result.endOffset;
        if (result.leafUuid) this.state.claude_leaf_uuid = result.leafUuid;
      } else {
        const result = injectMessages({
          file,
          sessionId: this.state.claude_session_id ?? "",
          cwd: realCwd(this.paths.root),
          version: this.claudeVersion(),
          messages: [{ role: "assistant", text: answer }],
          ...(gitBranch(this.paths.root) ? { gitBranch: gitBranch(this.paths.root) } : {}),
        });
        this.state.claude_read_offset = result.endOffset;
        if (result.leafUuid) this.state.claude_leaf_uuid = result.leafUuid;
      }
      this.saveState();
      return { injected: true };
    } catch (err) {
      return { injected: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Decide, on every switch, whether native injection is safe. */
  decideMode(): ModeDecision {
    if (this.cfg.claude.injection === "message") return { mode: "message", reason: 'claude.injection = "message"' };
    if (this.state.claude_mode === "message" && this.state.claude_session_id) {
      return { mode: "message", reason: "this Claude session was started in message mode" };
    }
    const major = majorOf(this.claudeVersion());
    if (major !== KNOWN_MAJOR) return { mode: "message", reason: `Claude Code ${this.claudeVersion()} is newer than the session format BERUNDA knows (${KNOWN_MAJOR}.x)` };
    const file = this.sessionFile();
    const sample = file && fs.existsSync(file) ? file : newestSessionSample();
    if (!sample) return { mode: "native", reason: `Claude Code ${this.claudeVersion()}, no session file to vet yet` };
    const report = detectFormat(readTail(sample));
    if (!report.known) return { mode: "message", reason: `session format not recognized: ${report.reason}` };
    return { mode: "native", reason: `Claude Code ${this.claudeVersion()}, known session format` };
  }

  private writeDetails(t: ImportedTurn): string | undefined {
    if (!t.detail) return undefined;
    const name = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.txt`;
    fs.writeFileSync(path.join(this.paths.details, name), t.detail, { mode: 0o600 });
    return `details/${name}`;
  }

  /**
   * Import whatever Claude wrote since the saved offset. With `block`, the
   * replies to the blocked request are flagged as a refusal.
   */
  importNew(skipUserText?: string, block?: Block): Turn[] {
    const file = this.sessionFile();
    if (!file || !fs.existsSync(file)) return [];
    const r = importSession(file, this.state.claude_read_offset, this.paths.root);
    flagRefusal(r.turns, block);
    const out: Turn[] = [];
    for (const t of r.turns) {
      // The handoff prompt of message mode is plumbing, not something the user said.
      if (skipUserText && t.role === "user" && t.text === skipUserText) continue;
      const ref = this.writeDetails(t);
      const { detail: _detail, ...turn } = t;
      out.push(this.transcript.append({ ...turn, ...(ref ? { detail_ref: ref } : {}) }));
    }
    this.state.claude_read_offset = r.offset;
    if (r.leafUuid) this.state.claude_leaf_uuid = r.leafUuid;
    this.saveState();
    return out;
  }

  private writeHandoffFile(text: string, label: string): string {
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}.md`;
    const file = path.join(this.paths.handoffs, name);
    fs.writeFileSync(file, text, { mode: 0o600 });
    return file;
  }

  /**
   * Run claude while following its session file. If Claude blocks a request
   * and auto-fallback is on, Claude is closed and the block returned.
   */
  private async runWatched(bin: string, args: string[], fromOffset: number, ignorePrompt?: string): Promise<{ code: number; block: Block | null }> {
    const extra = this.cfg.claude.refusal_pattern ? new RegExp(this.cfg.claude.refusal_pattern, "i") : undefined;
    const make = this.autoFallback()
      ? (onBlock: (b: Block) => void): SessionWatcher =>
          new ClaudeWatcher(
            () => this.sessionFile(),
            fromOffset,
            { onLimit: this.cfg.claude.fallback_on_limit, ...(extra ? { extra } : {}), ...(ignorePrompt ? { ignorePrompt } : {}) },
            onBlock,
            isPlumbing,
          )
      : null;
    return runWithWatcher(bin, args, this.paths.root, { component: "claude-binary", configKey: "claude.binary" }, make);
  }

  /** Whether auto-fallback is on (config and the session's /auto toggle). */
  autoFallback(): boolean {
    return this.cfg.claude.auto_fallback && this.state.auto_fallback;
  }

  /** Finish a watched run: import, and tie a block to the imported request. */
  private finish(code: number, started: number, block: Block | null, skipUserText?: string): LaunchResult {
    const imported = this.importNew(skipUserText, block ?? undefined);
    const durationMs = Date.now() - started;
    if (!block) return { code, imported, durationMs };
    const prompt = [...imported].reverse().find((t) => t.role === "user" && t.text === block.prompt);
    return { code, imported, durationMs, block: { ...block, promptTurnId: prompt?.id ?? null } };
  }

  /**
   * Switch to Claude: deliver the delta, hand over the terminal, and import
   * what happened when Claude exits. `onFallback` reports a drop to message mode.
   */
  async switchTo(items: Item[], deltaIds: number[], notify: (s: string) => void): Promise<LaunchResult> {
    const bin = this.binary();
    let decision = this.decideMode();
    if (decision.mode === "native") {
      try {
        return await this.launchNative(bin, items, deltaIds, notify);
      } catch (err) {
        if (!(err instanceof BerundaError) || err.component !== "claude-session") throw err;
        decision = { mode: "message", reason: err.message };
      }
    }
    notify(`claude: message handoff (${decision.reason})`);
    return this.launchMessage(bin, items, deltaIds);
  }

  private async launchNative(bin: string, items: Item[], deltaIds: number[], notify: (s: string) => void): Promise<LaunchResult> {
    const fresh = !this.state.claude_session_id || this.state.claude_mode !== "native";
    const id = fresh ? crypto.randomUUID() : (this.state.claude_session_id ?? crypto.randomUUID());
    const file = fresh ? sessionPath(this.paths.root, id) : (this.sessionFile() ?? sessionPath(this.paths.root, id));
    // Catch up on anything Claude wrote that we haven't imported (e.g. after a crash).
    if (!fresh) this.importNew();
    const messages = renderClaudeMessages(items);
    if (fresh && messages.length === 0) {
      // Nothing to carry over yet: a brand-new Claude session with the chosen id.
      this.state.claude_session_id = id;
      this.state.claude_mode = "native";
      this.state.claude_read_offset = 0;
      this.saveState();
      const started = Date.now();
      const run = await this.runWatched(bin, ["--session-id", id], 0);
      return this.finish(run.code, started, run.block);
    }
    if (fresh && messages[0]?.role !== "user") {
      // A Claude conversation must open with a user turn.
      messages.unshift({ role: "user", text: "(continuing our conversation)" });
    }
    const res = injectMessages({
      file,
      sessionId: id,
      cwd: realCwd(this.paths.root),
      version: this.claudeVersion(),
      messages,
      ...(gitBranch(this.paths.root) ? { gitBranch: gitBranch(this.paths.root) } : {}),
    });
    this.state.claude_session_id = id;
    this.state.claude_mode = "native";
    this.state.claude_read_offset = res.endOffset;
    if (res.leafUuid) this.state.claude_leaf_uuid = res.leafUuid;
    this.saveState();
    const started = Date.now();
    const run = await this.runWatched(bin, ["--resume", id], res.endOffset);
    const code = run.code;
    const durationMs = Date.now() - started;
    const sizeNow = fs.existsSync(file) ? fs.statSync(file).size : 0;
    // A resume Claude refused (unknown session, rejected history) exits at once with nothing written.
    if (code !== 0 && durationMs < 8000 && sizeNow <= res.endOffset) {
      this.state.claude_session_id = null;
      this.state.claude_mode = null;
      this.saveState();
      throw new BerundaError("claude-session", `claude --resume exited with code ${code} straight away`, "claude.injection");
    }
    this.transcript.markSeen("claude", deltaIds);
    notify(`claude: native session ${id.slice(0, 8)}… (${messages.length} turns injected)`);
    return this.finish(code, started, run.block);
  }

  private async launchMessage(bin: string, items: Item[], deltaIds: number[]): Promise<LaunchResult> {
    const existing = this.state.claude_mode === "message" ? this.state.claude_session_id : null;
    const id = existing ?? crypto.randomUUID();
    let prompt = items.length ? renderClaudeFallbackPrompt(items) : "";
    if (prompt.length > MAX_ARG_PROMPT || (isBatchShim(bin) && prompt.includes("\n"))) {
      const file = this.writeHandoffFile(prompt, "to-claude");
      const rel = path.relative(this.paths.root, file).split(path.sep).join("/");
      prompt = `Our conversation so far is in @${rel}. "Me" is me and "You" is you (your own earlier replies and actions). Read it and carry on from where it ends, without mentioning the file.`;
    }
    const args = existing ? ["--resume", id] : ["--session-id", id];
    if (prompt) args.push(prompt);
    const before = existing ? (this.sessionFile() ?? "") : "";
    if (existing && before && fs.existsSync(before)) this.importNew();
    const offsetBefore = this.state.claude_read_offset;
    if (!existing) {
      this.state.claude_session_id = id;
      this.state.claude_mode = "message";
      this.state.claude_read_offset = 0;
      this.saveState();
    }
    const started = Date.now();
    const run = await this.runWatched(bin, args, existing ? offsetBefore : 0, prompt || undefined);
    const code = run.code;
    const file = this.sessionFile();
    const wrote = file !== null && fs.existsSync(file) && fs.statSync(file).size > (existing ? offsetBefore : 0);
    if (!wrote) {
      if (!existing) {
        this.state.claude_session_id = null;
        this.state.claude_mode = null;
        this.saveState();
      }
      throw new BerundaError("claude-binary", `Claude exited (code ${code}) without starting the conversation`, "claude.binary", "Run `claude` once by hand to check it starts and is signed in.");
    }
    // The handoff prompt itself is plumbing: skip importing it as a user turn.
    this.transcript.markSeen("claude", deltaIds);
    return this.finish(code, started, run.block, prompt || undefined);
  }

  /**
   * Ask Claude for a first-person summary in a forked copy of the session, so
   * the request never appears in the main Claude history.
   */
  async forkSummary(request: string, notify: (s: string) => void): Promise<string> {
    const id = this.state.claude_session_id;
    if (!id) throw new BerundaError("claude-session", "There is no Claude session to summarize", "handoff.local_compact_max_tokens");
    const forkId = crypto.randomUUID();
    const dir = path.join(claudeHome(), "projects", projectKey(realCwd(this.paths.root)));
    const started = Date.now();
    notify("claude: writing a handoff summary in a forked session. Type /exit once the summary appears.");
    await runClaude(this.binary(), ["--resume", id, "--fork-session", "--session-id", forkId, request], this.paths.root);
    let file = findSessionFile(this.paths.root, forkId);
    if (!file) {
      // Older builds pick their own id for the fork: take the newest new file.
      const candidates = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl") && f !== `${id}.jsonl`)
        .map((f) => path.join(dir, f))
        .filter((f) => fs.statSync(f).mtimeMs >= started);
      file = candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? null;
    }
    if (!file) throw new BerundaError("claude-session", "The forked summary session was not found", "handoff.local_compact_max_tokens");
    const text = lastAssistantText(fs.readFileSync(file, "utf8"));
    if (!text) throw new BerundaError("claude-session", "Claude's forked session has no summary in it", "handoff.local_compact_max_tokens");
    return text;
  }
}

export function lastAssistantText(fileText: string): string {
  let last = "";
  let lastId: string | null = null;
  for (const line of fileText.split("\n")) {
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(o) || o.type !== "assistant" || o.isSidechain === true || !isObj(o.message)) continue;
    const msg = o.message;
    const id = typeof msg.id === "string" ? msg.id : null;
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const text = blocks
      .map((b) => (isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n\n");
    if (!text) continue;
    last = id !== null && id === lastId ? `${last}\n\n${text}` : text;
    lastId = id;
  }
  return last.trim();
}

export function describeError(err: unknown): string {
  return errorMessage(err);
}
