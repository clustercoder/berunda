import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { ClaudeHead } from "./claude/head.js";
import type { Config } from "./core/config.js";
import { BerundaError, errorMessage, formatError } from "./core/errors.js";
import { ensureProject, type ProjectPaths } from "./core/project.js";
import { defaultState, readState, writeState, type State } from "./core/state.js";
import { formatTokens } from "./core/tokens.js";
import { Transcript, type Head, type Turn } from "./core/transcript.js";
import { DaemonClient, ensureDaemon, stopDaemon } from "./deepseek/client.js";
import type { SendResultWire } from "./deepseek/protocol.js";
import { transcriptMarkdown } from "./export.js";
import { planHandoff, previewLine, SUMMARY_REQUEST, withSummary, type HandoffPlan, type Item } from "./handoff/pipeline.js";
import { DEEPSEEK_SYNC_FILE_MESSAGE, renderDeepSeekSync, renderDeepSeekSyncFile } from "./handoff/render.js";
import { err, out, ui } from "./ui/term.js";

const HELP = `Commands:
  /claude            Switch to Claude Code with the conversation injected
  /deepseek          Switch back (also happens when Claude exits)
  /think on|off      DeepThink toggle (default on)
  /search on|off     Search toggle (default on)
  /detail <n>        Send the full diff or output behind action note n to DeepSeek
  /attach <file> [message]  Upload a project file to DeepSeek
  /status            Active head, toggles, token counts, pending delta sizes
  /history [n]       Show the last n turns
  /reasoning show|hide  Show or collapse DeepSeek's reasoning
  /show              Bring the Chrome window to the front
  /quit [stop]       Exit (add "stop" to also close the daemon and Chrome)
Anything else is sent to the active head.`;

type Choice = "full" | "compact" | "cancel";

export class Session {
  readonly transcript: Transcript;
  readonly state: State;
  readonly claude: ClaudeHead;
  private client: DaemonClient | null = null;
  private rl: readline.Interface | null = null;
  private dirty = { think: false, search: false };
  private showReasoning = true;
  private cache = new Map<Head, { rev: number; plan: HandoffPlan }>();
  private busy = false;
  private history: string[] = [];
  private queue: string[] = [];
  private pendingAsk: ((line: string) => void) | null = null;
  private inputClosed = false;
  private finish: ((code: number) => void) | null = null;

  constructor(
    readonly cfg: Config,
    readonly paths: ProjectPaths,
    client?: DaemonClient,
  ) {
    this.client = client ?? null;
    this.transcript = Transcript.open(paths.session);
    this.state = readState(paths.state, defaultState(cfg.deepseek.think, cfg.deepseek.search));
    this.claude = new ClaudeHead(cfg, paths, this.state, () => this.save(), this.transcript);
  }

  save(): void {
    writeState(this.paths.state, this.state);
  }

  prompt(): string {
    const parts: string[] = [this.state.active_head];
    if (this.state.active_head === "deepseek") {
      if (this.state.think) parts.push("think");
      if (this.state.search) parts.push("search");
    }
    return `[${parts.join(" · ")}] > `;
  }

  /** The prepared handoff to a head, rebuilt only when the transcript changed. */
  plan(target: Head): HandoffPlan {
    const hit = this.cache.get(target);
    if (hit && hit.rev === this.transcript.revision) return hit.plan;
    const plan = planHandoff(this.transcript.all(), target, this.cfg);
    this.cache.set(target, { rev: this.transcript.revision, plan });
    return plan;
  }

  /** Prepare the next delta for the other head in the background, so a switch only delivers. */
  private prebuild(): void {
    setImmediate(() => {
      try {
        this.plan("claude");
        this.plan("deepseek");
      } catch {
        // rebuilt (and reported) on the real switch
      }
    });
  }

  private async daemon(): Promise<DaemonClient> {
    this.client ??= DaemonClient.fromConfig(this.cfg, await ensureDaemon());
    return this.client;
  }

  /** Ask a question; the next input line answers it. */
  private ask(q: string): Promise<string> {
    process.stdout.write(q);
    return new Promise((resolve) => {
      const queued = this.queue.shift();
      if (queued !== undefined) {
        out(queued);
        resolve(queued);
        return;
      }
      this.pendingAsk = resolve;
      if (!this.rl) this.openReadline();
    });
  }

  /** Show the cost preview for a non-trivial switch and let the user choose. */
  private async preview(plan: HandoffPlan): Promise<Choice> {
    if (plan.deltaIds.length === 0) return "full";
    if (!plan.needsPreview) {
      out(ui.dim(previewLine(plan)));
      return plan.tier === "verbatim" ? "full" : "compact";
    }
    out(ui.head(previewLine(plan)));
    const full = formatTokens(plan.fullTokens);
    const compact = plan.tier === "summary" ? `${plan.source} summary + last ${plan.keep.length} turns` : `~${formatTokens(plan.compactTokens)}`;
    for (;;) {
      const a = (await this.ask(`  [f]ull ~${full} · [c]ompact ${compact} · [x] cancel? `)).trim().toLowerCase();
      if (a === "f" || a === "full") return "full";
      if (a === "c" || a === "compact" || a === "") return plan.tier === "verbatim" ? "full" : "compact";
      if (a === "x" || a === "cancel") return "cancel";
    }
  }

  /** Items to deliver for a plan and a choice, asking the source model for a summary if needed. */
  private async itemsFor(plan: HandoffPlan, choice: Choice): Promise<Item[]> {
    if (choice === "full" || plan.tier === "verbatim") return plan.full;
    if (plan.tier === "compact") return plan.compact;
    const summary = plan.source === "claude" ? await this.claude.forkSummary(SUMMARY_REQUEST, (s) => out(ui.dim(s))) : await this.deepseekSummary();
    return withSummary(plan, summary);
  }

  /** DeepSeek as summary source: asked in its own thread, never logged as a turn. */
  private async deepseekSummary(): Promise<string> {
    out(ui.dim("deepseek: writing a handoff summary in this chat (one extra message)…"));
    const client = await this.daemon();
    const res = await client.request<SendResultWire>({ op: "send", text: SUMMARY_REQUEST, chatUrl: this.state.deepseek_chat_url, toggles: this.toggles() });
    this.afterSend(res);
    return res.answer;
  }

  private toggles(): { think: boolean; search: boolean; thinkDirty: boolean; searchDirty: boolean } {
    return { think: this.state.think, search: this.state.search, thinkDirty: this.dirty.think, searchDirty: this.dirty.search };
  }

  private afterSend(res: SendResultWire): void {
    this.state.deepseek_chat_url = res.chatUrl;
    for (const k of ["think", "search"] as const) {
      const adopted = res.adopted[k];
      if (adopted !== undefined) {
        this.state[k] = adopted;
        out(ui.dim(`(${k === "think" ? "DeepThink" : "Search"} was turned ${adopted ? "on" : "off"} in the browser; keeping that)`));
      }
    }
    this.dirty = { think: false, search: false };
    this.state.daily = { date: new Date().toISOString().slice(0, 10), count: res.dailyCount };
    this.save();
    if (res.warning) out(ui.warn(res.warning));
  }

  /**
   * Send a message to DeepSeek, carrying any turns it hasn't seen as a sync.
   * `logText` is what goes into the transcript as the user's turn.
   */
  async sendToDeepSeek(text: string, opts: { file?: string; logText?: string; seenBy?: Head[] } = {}): Promise<void> {
    const plan = this.plan("deepseek");
    let message = text;
    const files = opts.file ? [opts.file] : [];
    if (plan.deltaIds.length > 0) {
      const choice = await this.preview(plan);
      if (choice === "cancel") {
        out("Cancelled; nothing was sent.");
        return;
      }
      const items = await this.itemsFor(plan, choice);
      const sync = renderDeepSeekSync(items, text);
      if (sync.length > this.cfg.deepseek.paste_limit_chars) {
        // Over the paste limit: the sync travels as an attached .md file with a one-line message.
        files.unshift(this.writeHandoff(renderDeepSeekSyncFile(items), "to-deepseek"));
        message = `${DEEPSEEK_SYNC_FILE_MESSAGE}\n\n---\n\n${text}`;
      } else {
        message = sync;
      }
    }
    await this.sendRaw(message, files, plan.deltaIds, opts.logText ?? text, opts.seenBy);
  }

  private writeHandoff(text: string, label: string): string {
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}.md`;
    const f = path.join(this.paths.handoffs, name);
    fs.writeFileSync(f, text, { mode: 0o600 });
    return f;
  }

  private async sendRaw(message: string, files: string[], deltaIds: number[], logText: string | null, seenBy?: Head[]): Promise<void> {
    const client = await this.daemon();
    let inReasoning = false;
    let inAnswer = false;
    let hiddenNoted = false;
    const res = await client.request<SendResultWire>(
      { op: "send", text: message, ...(files.length ? { files } : {}), chatUrl: this.state.deepseek_chat_url, toggles: this.toggles() },
      (e) => {
        if (e.type === "delta") {
          if (e.delta.reasoning) {
            if (this.showReasoning) {
              if (!inReasoning) process.stdout.write(ui.dim("┊ "));
              inReasoning = true;
              process.stdout.write(ui.dim(e.delta.reasoning.replace(/\n/g, "\n┊ ")));
            } else if (!hiddenNoted) {
              hiddenNoted = true;
              process.stdout.write(ui.dim("(thinking…)"));
            }
          }
          if (e.delta.answer) {
            if (!inAnswer && (inReasoning || hiddenNoted)) process.stdout.write("\n\n");
            inAnswer = true;
            process.stdout.write(e.delta.answer);
          }
        } else if (e.type === "blocked") {
          out("\n" + ui.warn(e.reason));
        } else {
          out(ui.dim(e.message));
        }
      },
    );
    if (!inAnswer) {
      // Nothing streamed (page fallback): print the finished reply.
      if (inReasoning || hiddenNoted) process.stdout.write("\n\n");
      process.stdout.write(res.answer);
    }
    process.stdout.write("\n");
    // Delivery succeeded: only now mark the sync as seen and log the turns.
    this.transcript.markSeen("deepseek", deltaIds);
    if (logText !== null) {
      this.transcript.append({ role: "user", text: logText, seen_by: seenBy ?? ["deepseek"] });
      const reply = this.transcript.append({ role: "assistant", head: "deepseek", text: res.answer, seen_by: ["deepseek"] });
      if (res.reasoning) fs.appendFileSync(this.paths.reasoning, JSON.stringify({ turn: reply.id, text: res.reasoning }) + "\n", { mode: 0o600 });
    }
    this.afterSend(res);
    this.prebuild();
  }

  /** Hand the terminal to Claude Code with everything it hasn't seen. */
  async switchToClaude(): Promise<void> {
    const plan = this.plan("claude");
    const decision = this.claude.decideMode();
    out(ui.dim(`claude: ${decision.mode} mode (${decision.reason})`));
    const choice = await this.preview(plan);
    if (choice === "cancel") {
      out("Cancelled; staying with DeepSeek.");
      return;
    }
    const items = await this.itemsFor(plan, choice);
    this.state.active_head = "claude";
    this.save();
    this.closeReadline();
    out(ui.head("→ Claude Code. Exit Claude (/exit or Ctrl+D) to come back to DeepSeek."));
    try {
      const res = await this.claude.switchTo(items, plan.deltaIds, (s) => out(ui.dim(s)));
      const actions = res.imported.filter((t) => t.role === "action").length;
      out(ui.head(`← back to DeepSeek. Imported ${res.imported.length - actions} turns and ${actions} action notes from Claude.`));
    } finally {
      this.state.active_head = "deepseek";
      this.save();
      this.prebuild();
    }
  }

  async detail(arg: string): Promise<void> {
    const n = Number(arg.replace(/^#/, ""));
    const turn = Number.isInteger(n) ? this.transcript.get(n) : undefined;
    if (!turn) return out(`No turn ${arg}. /history shows turn numbers.`);
    if (!turn.detail_ref) return out(`Turn ${n} has no stored detail.`);
    const file = path.join(this.paths.dir, turn.detail_ref);
    let detail: string;
    try {
      detail = fs.readFileSync(file, "utf8");
    } catch (e) {
      throw new BerundaError("transcript", `Cannot read ${file}: ${errorMessage(e)}`, "(.berunda/details/)");
    }
    const header = `Here is the full output behind what you did earlier (${turn.text}):`;
    const body = `${header}\n\n\`\`\`\n${detail}\n\`\`\``;
    // Claude made the action and already holds it; DeepSeek gets it now.
    if (body.length > this.cfg.deepseek.paste_limit_chars) {
      const f = this.writeHandoff(detail, `detail-${n}`);
      await this.sendToDeepSeek(`${header} It's in the attached file.`, { file: f, logText: `[/detail ${n}] ${header}`, seenBy: ["deepseek", "claude"] });
    } else {
      await this.sendToDeepSeek(body, { logText: `[/detail ${n}] ${header}`, seenBy: ["deepseek", "claude"] });
    }
  }

  async attach(args: string): Promise<void> {
    const m = /^("[^"]+"|\S+)\s*([\s\S]*)$/.exec(args.trim());
    if (!m?.[1]) return out("Usage: /attach <file> [message]");
    const rel = m[1].replace(/^"|"$/g, "");
    const file = path.resolve(this.paths.root, rel);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return out(`No such file: ${rel}`);
    const text = m[2]?.trim() || `I've attached ${path.basename(file)}.`;
    await this.sendToDeepSeek(text, { file, logText: `${text}\n[attached ${path.relative(this.paths.root, file).split(path.sep).join("/")}]` });
  }

  status(): void {
    const s = this.state;
    const toClaude = this.plan("claude");
    const toDeepSeek = this.plan("deepseek");
    out(`active head:   ${s.active_head}`);
    out(`toggles:       DeepThink ${s.think ? "on" : "off"}, Search ${s.search ? "on" : "off"}`);
    out(`transcript:    ${this.transcript.all().length} turns, ~${formatTokens(this.transcript.totalTokens())} tokens`);
    out(`pending:       → claude ${toClaude.deltaIds.length} turns (~${formatTokens(toClaude.fullTokens)}), → deepseek ${toDeepSeek.deltaIds.length} turns (~${formatTokens(toDeepSeek.fullTokens)})`);
    out(`deepseek chat: ${s.deepseek_chat_url ?? "(new chat on first message)"}`);
    out(`claude:        ${s.claude_session_id ? `${s.claude_session_id} (${s.claude_mode ?? "?"} mode)` : "(no session yet)"}`);
    out(`today:         ${s.daily.date === new Date().toISOString().slice(0, 10) ? s.daily.count : 0} DeepSeek messages (soft limit ${this.cfg.deepseek.daily_soft_limit})`);
  }

  historyLines(n: number): string[] {
    return this.transcript.last(n).map((t: Turn) => {
      const who = t.role === "user" ? "you" : t.role === "action" ? `${t.head ?? "claude"} action` : (t.head ?? "?");
      const first = t.text.split("\n")[0] ?? "";
      const more = t.text.includes("\n") || first.length > 100 ? " …" : "";
      return `${ui.dim(`#${t.id}`)} ${ui.bold(who)}: ${first.slice(0, 100)}${more}${t.detail_ref ? ui.dim(" [/detail]") : ""}`;
    });
  }

  private setToggle(name: "think" | "search", arg: string): void {
    const a = arg.trim().toLowerCase();
    if (a !== "on" && a !== "off") return out(`Usage: /${name} on|off (now ${this.state[name] ? "on" : "off"})`);
    this.state[name] = a === "on";
    this.dirty[name] = true;
    this.save();
  }

  /** Handle one line of input. Returns false when the session should end. */
  async handle(line: string): Promise<boolean> {
    const text = line.trim();
    if (!text) return true;
    if (!text.startsWith("/")) {
      await this.sendToDeepSeek(line.replace(/\s+$/, ""));
      return true;
    }
    const cmd = text.split(/\s+/)[0] ?? "";
    const rest = text.slice(cmd.length).trim();
    switch (cmd) {
      case "/claude":
        await this.switchToClaude();
        return true;
      case "/deepseek":
        out("DeepSeek is the active head. (Exiting Claude switches back automatically.)");
        return true;
      case "/think":
      case "/search":
        this.setToggle(cmd.slice(1) as "think" | "search", rest);
        return true;
      case "/detail":
        await this.detail(rest);
        return true;
      case "/attach":
        await this.attach(rest);
        return true;
      case "/status":
        this.status();
        return true;
      case "/history":
        for (const l of this.historyLines(Number(rest) > 0 ? Number(rest) : 10)) out(l);
        return true;
      case "/reasoning":
        this.showReasoning = rest !== "hide" && rest !== "off";
        out(`Reasoning ${this.showReasoning ? "shown" : "collapsed"}.`);
        return true;
      case "/show":
        await (await this.daemon()).request({ op: "show" });
        return true;
      case "/quit":
      case "/exit":
        if (rest === "stop") {
          await stopDaemon(this.cfg);
          out("Daemon and Chrome stopped.");
        }
        return false;
      case "/help":
        out(HELP);
        return true;
      default:
        out(`Unknown command ${cmd}. /help lists commands. (To send text starting with "/", add a space before it.)`);
        return true;
    }
  }

  private openReadline(): readline.Interface {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY, history: this.history, historySize: 500 });
    rl.on("history", (h: string[]) => {
      this.history = h;
    });
    rl.on("line", (line) => {
      if (this.pendingAsk) {
        const answer = this.pendingAsk;
        this.pendingAsk = null;
        answer(line);
        return;
      }
      this.queue.push(line);
      this.pump();
    });
    rl.on("close", () => {
      if (this.rl !== rl) return; // closed on purpose to hand the terminal to Claude
      this.inputClosed = true;
      this.rl = null;
      this.pendingAsk?.("");
      this.pendingAsk = null;
      this.pump();
    });
    rl.on("SIGINT", () => {
      if (this.busy) out(ui.dim("\n(waiting for the current reply to finish; /quit afterwards to leave)"));
      else rl.close();
    });
    this.rl = rl;
    return rl;
  }

  private closeReadline(): void {
    const rl = this.rl;
    this.rl = null;
    rl?.close();
  }

  private showPrompt(): void {
    if (!this.rl) this.openReadline();
    this.rl?.setPrompt(this.prompt());
    this.rl?.prompt();
  }

  /** Handle queued input lines one at a time; nothing is sent in parallel. */
  private pump(): void {
    if (this.busy) return;
    const line = this.queue.shift();
    if (line === undefined) {
      if (this.inputClosed) this.end(0);
      return;
    }
    this.busy = true;
    if (!process.stdin.isTTY) out(`${this.prompt()}${line}`);
    this.handle(line)
      .then((keep) => {
        this.busy = false;
        if (!keep) return this.end(0);
        if (this.queue.length === 0 && !this.inputClosed) this.showPrompt();
        this.pump();
      })
      .catch((e: unknown) => {
        this.busy = false;
        out("");
        err(ui.bad(formatError(e)));
        if (this.queue.length === 0 && !this.inputClosed) this.showPrompt();
        this.pump();
      });
  }

  private end(code: number): void {
    const f = this.finish;
    this.finish = null;
    this.closeReadline();
    f?.(code);
  }

  /** The interactive loop. */
  async run(): Promise<number> {
    if (this.transcript.recoveredBytes > 0) out(ui.warn(`Recovered from a crash: dropped ${this.transcript.recoveredBytes} bytes of an incomplete record.`));
    if (this.state.active_head === "claude") {
      // BERUNDA exited while Claude was running: pick up what Claude did.
      const imported = this.claude.importNew();
      if (imported.length) out(ui.dim(`Imported ${imported.length} turns from the last Claude session.`));
      this.state.active_head = "deepseek";
      this.save();
    }
    const n = this.transcript.all().length;
    out(ui.head("berunda") + ui.dim(` · ${n ? `resuming ${n} turns` : "new session"} · /help for commands`));
    this.prebuild();
    return new Promise<number>((resolve) => {
      this.finish = resolve;
      this.showPrompt();
    });
  }
}

function archiveSession(paths: ProjectPaths): string | null {
  if (!fs.existsSync(paths.session) && !fs.existsSync(paths.state)) return null;
  const dir = path.join(paths.dir, "archive", new Date().toISOString().replace(/[:.]/g, "-"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of [paths.session, paths.state, paths.reasoning]) {
    if (fs.existsSync(f)) fs.renameSync(f, path.join(dir, path.basename(f)));
  }
  return dir;
}

export async function runApp(cfg: Config, cwd: string, cmd: string | undefined, rest: string[]): Promise<number> {
  const paths = ensureProject(cwd);
  switch (cmd) {
    case undefined:
      return new Session(cfg, paths).run();
    case "new": {
      const archived = archiveSession(paths);
      if (archived) out(ui.dim(`Previous session archived in ${path.relative(cwd, archived)}`));
      return new Session(cfg, paths).run();
    }
    case "export": {
      const t = Transcript.open(paths.session);
      const md = transcriptMarkdown(t.all(), `BERUNDA transcript: ${path.basename(cwd)}`);
      const target = rest[0];
      if (!target) {
        process.stdout.write(md);
        return 0;
      }
      try {
        fs.writeFileSync(path.resolve(cwd, target), md);
      } catch (e) {
        throw new BerundaError("export", `Cannot write ${target}: ${errorMessage(e)}`, "(the export path)");
      }
      out(`Wrote ${t.all().length} turns to ${target}`);
      return 0;
    }
    default:
      err(`berunda: unknown command '${cmd}'. Run berunda --help.`);
      return 2;
  }
}
