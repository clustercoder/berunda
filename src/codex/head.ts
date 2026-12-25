import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { flagRefusal, isBatchShim, runWithWatcher, type LaunchResult } from "../claude/head.js";
import type { Block, SessionWatcher } from "../claude/refusal.js";
import type { ImportedTurn } from "../claude/import.js";
import type { Config } from "../core/config.js";
import { BerundaError } from "../core/errors.js";
import type { FallbackInjectionResult } from "../core/fallback-inject.js";
import type { ProjectPaths } from "../core/project.js";
import type { State } from "../core/state.js";
import type { Transcript, Turn } from "../core/transcript.js";
import type { Item } from "../handoff/pipeline.js";
import { codexFilePrompt, renderCodexPrompt } from "../handoff/render.js";
import { codexVersion, findCodex } from "./binary.js";
import { importRollout } from "./import.js";
import { findNewRollout, findRollout } from "./session.js";
import { CodexWatcher } from "./watch.js";

/** Positional prompts longer than this go through a file (Windows' cmd.exe line limit is 8191). */
const MAX_ARG_PROMPT = 6000;

/**
 * The Codex head: the official `codex` binary, run interactively in this
 * terminal. History reaches it as a message (its first prompt, or the prompt
 * of `codex resume <id>`); what it does is read back from its rollout file.
 */
export class CodexHead {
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
    this.bin ??= findCodex(this.cfg.codex.binary);
    return this.bin;
  }

  codexVersion(): string {
    this.version ??= codexVersion(this.binary());
    return this.version;
  }

  private sessionFile(): string | null {
    if (this.state.codex_file && fs.existsSync(this.state.codex_file)) return this.state.codex_file;
    const id = this.state.codex_session_id;
    if (!id) return null;
    const f = findRollout(id);
    if (f) {
      this.state.codex_file = f;
      this.saveState();
    }
    return f;
  }

  private writeDetails(t: ImportedTurn): string | undefined {
    if (!t.detail) return undefined;
    const name = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}.txt`;
    fs.writeFileSync(path.join(this.paths.details, name), t.detail, { mode: 0o600 });
    return `details/${name}`;
  }

  /** Whether auto-fallback is on for Codex (config and the session's /auto toggle). */
  autoFallback(): boolean {
    return this.cfg.codex.auto_fallback && this.state.auto_fallback;
  }

  injectFallbackReply(_answer: string): FallbackInjectionResult {
    if (!this.cfg.codex.fallback_injection) {
      return { injected: false, reason: "codex.fallback_injection is off" };
    }
    return { injected: true };
  }

  /**
   * Import whatever Codex wrote since the saved offset. With `block`, the
   * replies to the blocked request are flagged as a refusal.
   */
  importNew(skipUserText?: string, block?: Block): Turn[] {
    const file = this.sessionFile();
    if (!file) return [];
    const r = importRollout(file, this.state.codex_read_offset, this.paths.root);
    flagRefusal(r.turns, block, (a, b) => a.trim() === b.trim());
    const out: Turn[] = [];
    for (const t of r.turns) {
      // The recap prompt is plumbing, not something the user said.
      if (skipUserText && t.role === "user" && t.text.trim() === skipUserText.trim()) continue;
      const ref = this.writeDetails(t);
      const { detail: _detail, ...turn } = t;
      out.push(this.transcript.append({ ...turn, ...(ref ? { detail_ref: ref } : {}) }));
    }
    this.state.codex_read_offset = r.offset;
    this.saveState();
    return out;
  }

  private writeHandoffFile(text: string): string {
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-to-codex.md`;
    const file = path.join(this.paths.handoffs, name);
    fs.writeFileSync(file, text, { mode: 0o600 });
    return file;
  }

  /**
   * Switch to Codex: deliver the delta as a prompt, hand over the terminal, and
   * import what happened when Codex exits.
   */
  async switchTo(items: Item[], deltaIds: number[], notify: (s: string) => void): Promise<LaunchResult> {
    const bin = this.binary();
    const existing = this.sessionFile() !== null ? this.state.codex_session_id : null;
    // Catch up on anything Codex wrote that we haven't imported (e.g. after a crash).
    if (existing) this.importNew();
    let prompt = items.length ? renderCodexPrompt(items, existing !== null) : "";
    if (prompt.length > MAX_ARG_PROMPT || (isBatchShim(bin) && prompt.includes("\n"))) {
      const file = this.writeHandoffFile(prompt);
      prompt = codexFilePrompt(path.relative(this.paths.root, file).split(path.sep).join("/"));
    }
    const args = existing ? ["resume", existing] : [];
    if (prompt) args.push(prompt);
    const sizeBefore = existing ? fs.statSync(this.sessionFile() ?? "").size : 0;
    const started = Date.now();
    // A new session's file only appears once Codex starts: the watcher looks for it as it goes.
    let watched: string | null = existing ? this.sessionFile() : null;
    const fileNow = (): string | null => {
      watched ??= findNewRollout(this.paths.root, started)?.file ?? null;
      return watched;
    };
    const extra = this.cfg.codex.refusal_pattern ? new RegExp(this.cfg.codex.refusal_pattern, "i") : undefined;
    const make = this.autoFallback()
      ? (onBlock: (b: Block) => void): SessionWatcher =>
          new CodexWatcher(fileNow, sizeBefore, { onLimit: this.cfg.codex.fallback_on_limit, ...(extra ? { extra } : {}), ...(prompt ? { ignorePrompt: prompt } : {}) }, onBlock)
      : null;
    const { code, block } = await runWithWatcher(bin, args, this.paths.root, { component: "codex-binary", configKey: "codex.binary" }, make);
    const durationMs = Date.now() - started;
    if (!existing) {
      const found = findNewRollout(this.paths.root, started);
      if (!found) {
        throw new BerundaError("codex-session", `Codex exited (code ${code}) without starting a session in this folder`, "codex.binary", "Run `codex` once by hand here to check it starts, trusts this folder and is signed in.");
      }
      this.state.codex_session_id = found.meta.id;
      this.state.codex_file = found.file;
      this.state.codex_read_offset = 0;
      this.saveState();
      notify(`codex: session ${found.meta.id.slice(0, 8)}… (Codex ${found.meta.cliVersion || "?"})`);
    }
    const file = this.sessionFile();
    const grew = file !== null && fs.statSync(file).size > sizeBefore;
    // Only once Codex has the recap in its own history is the delta delivered.
    if (grew || !prompt) this.transcript.markSeen("codex", deltaIds);
    const imported = this.importNew(prompt || undefined, block ?? undefined);
    if (!block) return { code, imported, durationMs };
    const asked = [...imported].reverse().find((t) => t.role === "user" && t.text.trim() === block.prompt.trim());
    return { code, imported, durationMs, block: { ...block, promptTurnId: asked?.id ?? null } };
  }
}
