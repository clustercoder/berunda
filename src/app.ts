import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { ClaudeHead, type LaunchResult } from "./claude/head.js";
import type { Block } from "./claude/refusal.js";
import { locateCodex } from "./codex/binary.js";
import { CodexHead } from "./codex/head.js";
import type { Config } from "./core/config.js";
import { BerundaError, errorMessage, formatError } from "./core/errors.js";
import { ensureProject, type ProjectPaths } from "./core/project.js";
import { defaultState, readState, writeState, type State } from "./core/state.js";
import { estimateTokens, formatTokens } from "./core/tokens.js";
import { Transcript, type ChatHead, type Head, type TerminalHead, type Turn } from "./core/transcript.js";
import { DaemonClient, ensureDaemon, stopDaemon } from "./deepseek/client.js";
import type { SendResultWire } from "./deepseek/protocol.js";
import { transcriptMarkdown } from "./export.js";
import { planHandoff, previewLine, SUMMARY_REQUEST, withSummary, type HandoffPlan, type Item } from "./handoff/pipeline.js";
import { DEEPSEEK_SYNC_FILE_MESSAGE, renderDeepSeekSync, renderDeepSeekSyncFile, WORKSPACE_NOTE } from "./handoff/render.js";
import type { ChatDelta, ChatResult } from "./ollama/client.js";
import { buildOllamaRequest, OllamaHead, WORKSPACE_SHARE } from "./ollama/head.js";
import { banner } from "./ui/banner.js";
import { MarkdownStream } from "./ui/markdown.js";
import { select, type MenuOption } from "./ui/menu.js";
import { Screen } from "./ui/screen.js";
import { Spinner } from "./ui/spinner.js";
import { err, out, ui } from "./ui/term.js";
import { HEAD_COLOR, HEAD_GLYPH, HEAD_NAME, PALETTE, badge, box, columns, fg, meter, t } from "./ui/theme.js";
import { VERSION } from "./version.js";
import { snapshotOptions, snapshotProject, type Snapshot } from "./workspace/snapshot.js";

interface Command {
  name: string;
  args?: string;
  desc: string;
  group: "Heads" | "Settings" | "DeepSeek" | "Conversation" | "Session";
  /** Values offered by Tab completion. */
  choices?: string[];
}

const COMMANDS: Command[] = [
  { name: "claude", desc: "Hand the conversation to Claude Code (exit Claude to come back)", group: "Heads" },
  { name: "codex", desc: "Hand the conversation to Codex (exit Codex to come back)", group: "Heads" },
  { name: "deepseek", desc: "Chat with DeepSeek (the default home head)", group: "Heads" },
  { name: "ollama", args: "[model]", desc: "Chat with a local model through Ollama", group: "Heads" },
  { name: "heads", desc: "Which heads are installed and ready", group: "Heads" },
  { name: "settings", desc: "Fallback, project sharing and model settings", group: "Settings" },
  { name: "auto", args: "on|off", desc: "Move on by itself when Claude or Codex declines or hits a limit", group: "Settings", choices: ["on", "off"] },
  { name: "fallback", args: "deepseek|ollama", desc: "Where the conversation moves when Claude or Codex blocks", group: "Settings", choices: ["deepseek", "ollama"] },
  { name: "workspace", args: "[on|off|send]", desc: "Share the project's files with DeepSeek and Ollama", group: "Settings", choices: ["on", "off", "send"] },
  { name: "think", args: "on|off", desc: "DeepThink toggle", group: "DeepSeek", choices: ["on", "off"] },
  { name: "search", args: "on|off", desc: "Search toggle", group: "DeepSeek", choices: ["on", "off"] },
  { name: "reasoning", args: "show|hide", desc: "Show or collapse DeepSeek's reasoning", group: "DeepSeek", choices: ["show", "hide"] },
  { name: "attach", args: "<file> [message]", desc: "Upload a project file to DeepSeek", group: "DeepSeek" },
  { name: "detail", args: "<n>", desc: "Send the full diff or output behind action note n to DeepSeek", group: "DeepSeek" },
  { name: "show", desc: "Bring the Chrome window to the front", group: "DeepSeek" },
  { name: "status", desc: "Active head, toggles, token counts, pending handoffs", group: "Conversation" },
  { name: "history", args: "[n]", desc: "The last n turns, with their numbers", group: "Conversation" },
  { name: "clear", desc: "Clear the screen", group: "Session" },
  { name: "help", desc: "This list", group: "Session" },
  { name: "quit", args: "[stop]", desc: 'Exit ("stop" also closes the daemon and Chrome)', group: "Session", choices: ["stop"] },
];

function plainHelp(): string {
  const rows = COMMANDS.map((c) => `  /${`${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(24)} ${c.desc}`);
  return ["Commands:", ...rows, "Anything else is sent to the head you're chatting with (DeepSeek or Ollama)."].join("\n");
}

type Choice = "full" | "compact" | "cancel";

interface SendOpts {
  file?: string;
  logText?: string;
  seenBy?: Head[];
  /** Sent by BERUNDA itself (auto-fallback): no questions, no notices. */
  auto?: boolean;
  /** The user's turn is already in the transcript (a request Claude or Codex blocked). */
  existingTurnId?: number;
  /** Heads that get the reply only as the user's note (the head that declined the request). */
  aside?: Head[];
  /** Try to settle a refusal with the fallback answer before logging it. */
  injectFallbackReply?: (answer: string) => { injected: boolean; addToSeenBy?: Head };
  /** Attach the project snapshot even if it was already sent. */
  workspace?: boolean;
}

/** Prints one streamed reply: reasoning dimmed in a gutter, the answer as styled Markdown. */
class ReplyView {
  private inReasoning = false;
  private inAnswer = false;
  private hiddenNoted = false;
  private readonly md: MarkdownStream;

  constructor(
    private readonly fancy: boolean,
    markdown: boolean,
    accent: string,
    private readonly showReasoning: boolean,
  ) {
    this.md = new MarkdownStream(fancy && markdown, accent);
  }

  private dimmed(s: string): string {
    return this.fancy ? t.faint(s) : ui.dim(s);
  }

  get answered(): boolean {
    return this.inAnswer;
  }

  delta(d: ChatDelta): void {
    const gutter = this.dimmed("┊ ");
    if (d.reasoning) {
      if (this.showReasoning) {
        if (!this.inReasoning) process.stdout.write(gutter);
        this.inReasoning = true;
        // Dim each line on its own: the gutter's colour reset would undim the rest of the line.
        process.stdout.write(d.reasoning.split("\n").map((s) => this.dimmed(s)).join(`\n${gutter}`));
      } else if (!this.hiddenNoted) {
        this.hiddenNoted = true;
        process.stdout.write(this.dimmed("(thinking…)"));
      }
    }
    if (d.answer) {
      if (!this.inAnswer && (this.inReasoning || this.hiddenNoted)) process.stdout.write("\n\n");
      this.inAnswer = true;
      process.stdout.write(this.md.push(d.answer));
    }
  }

  /** Print the finished reply if nothing streamed, and close the Markdown. */
  end(answer: string): void {
    if (!this.inAnswer) {
      if (this.inReasoning || this.hiddenNoted) process.stdout.write("\n\n");
      process.stdout.write(this.md.push(answer));
    }
    process.stdout.write(this.md.end() + "\n");
  }
}

export class Session {
  readonly transcript: Transcript;
  readonly state: State;
  readonly claude: ClaudeHead;
  readonly codex: CodexHead;
  readonly ollama: OllamaHead;
  readonly screen: Screen;
  /** A real terminal on both ends: colours, header, menus, spinner. */
  readonly fancy: boolean;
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
  private lastSigint = 0;
  private readonly spinner: Spinner;

  constructor(
    readonly cfg: Config,
    readonly paths: ProjectPaths,
    client?: DaemonClient,
  ) {
    this.client = client ?? null;
    this.transcript = Transcript.open(paths.session);
    this.state = readState(
      paths.state,
      defaultState(cfg.deepseek.think, cfg.deepseek.search, { autoFallback: cfg.claude.auto_fallback || cfg.codex.auto_fallback, fallbackTarget: cfg.fallback.target, workspaceShare: cfg.workspace.share }),
    );
    const save = (): void => this.save();
    this.claude = new ClaudeHead(cfg, paths, this.state, save, this.transcript);
    this.codex = new CodexHead(cfg, paths, this.state, save, this.transcript);
    this.ollama = new OllamaHead(cfg, this.state, save);
    this.fancy = process.stdout.isTTY && process.stdin.isTTY;
    this.screen = new Screen(this.fancy && cfg.ui.header, path.basename(paths.root));
    this.spinner = new Spinner(this.fancy);
  }

  save(): void {
    writeState(this.paths.state, this.state);
  }

  /** The prompt as plain text. */
  prompt(): string {
    const parts: string[] = [this.state.chat_head];
    if (this.state.chat_head === "deepseek") {
      if (this.state.think) parts.push("think");
      if (this.state.search) parts.push("search");
    } else if (this.ollamaModelName()) {
      parts.push(this.ollamaModelName());
    }
    return `[${parts.join(" · ")}] > `;
  }

  /** The chosen Ollama model, if known without asking the server. */
  private ollamaModelName(): string {
    return this.ollama.current();
  }

  /** The prompt as shown in a terminal. */
  private styledPrompt(): string {
    if (!this.fancy) return this.prompt();
    const h = this.state.chat_head;
    const flag = (on: boolean, name: string): string => (on ? fg(HEAD_COLOR[h])(`●${name}`) : t.faint(`○${name}`));
    const toggles = h === "deepseek" ? ` ${flag(this.state.think, "think")} ${flag(this.state.search, "search")}` : this.ollamaModelName() ? ` ${t.faint(this.ollamaModelName())}` : "";
    return `${fg(HEAD_COLOR[h])(t.bold(`${HEAD_GLYPH[h]} ${h}`))}${toggles} ${fg(HEAD_COLOR[h])("❯")} `;
  }

  /** The prepared handoff to a head, rebuilt only when the transcript changed. */
  plan(target: Head): HandoffPlan {
    const hit = this.cache.get(target);
    if (hit && hit.rev === this.transcript.revision) return hit.plan;
    const plan = planHandoff(this.transcript.all(), target, this.cfg);
    this.cache.set(target, { rev: this.transcript.revision, plan });
    return plan;
  }

  /** Prepare the next delta for the other heads in the background, so a switch only delivers. */
  private prebuild(): void {
    setImmediate(() => {
      try {
        this.plan("claude");
        this.plan("codex");
        this.plan("deepseek");
      } catch {
        // rebuilt (and reported) on the real switch
      }
    });
    this.screen.setInfo(`${this.transcript.all().length} turns`);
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

  /** An arrow-key menu in a terminal, a typed answer otherwise. */
  private async choose<T>(title: string, options: (MenuOption<T> & { key: string })[], initial: number, accent: string): Promise<T | null> {
    if (this.fancy && this.cfg.ui.menus && this.queue.length === 0) {
      this.closeReadline();
      return select(title, options, initial, accent);
    }
    const hint = options.map((o) => `[${o.key}] ${o.label}`).join(" · ");
    for (;;) {
      const a = (await this.ask(`  ${title} ${hint}? `)).trim().toLowerCase();
      if (a === "") return options[initial]?.value ?? null;
      const hit = options.find((o) => o.key === a || o.label.toLowerCase().startsWith(a));
      if (hit) return hit.value;
    }
  }

  /** Show the cost preview for a non-trivial switch and let the user choose. */
  private async preview(plan: HandoffPlan): Promise<Choice> {
    if (plan.deltaIds.length === 0) return "full";
    if (!plan.needsPreview) {
      this.note(previewLine(plan));
      return plan.tier === "verbatim" ? "full" : "compact";
    }
    const accent = HEAD_COLOR[plan.target];
    out(fg(accent)(previewLine(plan)));
    const full = formatTokens(plan.fullTokens);
    const compact = plan.tier === "summary" ? `${plan.source} summary + last ${plan.keep.length} turns` : `~${formatTokens(plan.compactTokens)} tokens`;
    const options: (MenuOption<Choice> & { key: string })[] =
      plan.tier === "verbatim"
        ? [
            { label: "send", value: "full", key: "f", hint: `~${full} tokens, word for word` },
            { label: "cancel", value: "cancel", key: "x" },
          ]
        : [
            { label: "compact", value: "compact", key: "c", hint: compact },
            { label: "full", value: "full", key: "f", hint: `~${full} tokens, word for word` },
            { label: "cancel", value: "cancel", key: "x" },
          ];
    if (!this.fancy || !this.cfg.ui.menus) {
      // The typed form keeps the original wording: [f]ull · [c]ompact · [x] cancel.
      for (;;) {
        const a = (await this.ask(`  [f]ull ~${full} · [c]ompact ${compact} · [x] cancel? `)).trim().toLowerCase();
        if (a === "f" || a === "full") return "full";
        if (a === "c" || a === "compact" || a === "") return plan.tier === "verbatim" ? "full" : "compact";
        if (a === "x" || a === "cancel") return "cancel";
      }
    }
    return (await this.choose(`handoff → ${plan.target}`, options, 0, accent)) ?? "cancel";
  }

  /** Items to deliver for a plan and a choice, asking the source model for a summary if needed. */
  private async itemsFor(plan: HandoffPlan, choice: Choice): Promise<Item[]> {
    if (choice === "full" || plan.tier === "verbatim") return plan.full;
    if (plan.tier === "compact") return plan.compact;
    const summary = plan.source === "claude" ? await this.claude.forkSummary(SUMMARY_REQUEST, (s) => this.note(s)) : await this.deepseekSummary();
    return withSummary(plan, summary);
  }

  /** DeepSeek as summary source: asked in its own thread, never logged as a turn. */
  private async deepseekSummary(): Promise<string> {
    this.note("deepseek: writing a handoff summary in this chat (one extra message)…");
    const client = await this.daemon();
    const res = await client.request<SendResultWire>({ op: "send", text: SUMMARY_REQUEST, chatUrl: this.state.deepseek_chat_url, toggles: this.toggles() });
    this.afterSend(res, false);
    return res.answer;
  }

  private toggles(): { think: boolean; search: boolean; thinkDirty: boolean; searchDirty: boolean } {
    return { think: this.state.think, search: this.state.search, thinkDirty: this.dirty.think, searchDirty: this.dirty.search };
  }

  /** A quiet one-line notice. */
  private note(s: string): void {
    out(this.fancy ? t.muted(`  ${s}`) : ui.dim(s));
  }

  private afterSend(res: SendResultWire, quiet: boolean): void {
    this.state.deepseek_chat_url = res.chatUrl;
    for (const k of ["think", "search"] as const) {
      const adopted = res.adopted[k];
      if (adopted !== undefined) {
        this.state[k] = adopted;
        if (!quiet) this.note(`(${k === "think" ? "DeepThink" : "Search"} was turned ${adopted ? "on" : "off"} in the browser; keeping that)`);
      }
    }
    this.dirty = { think: false, search: false };
    this.state.daily = { date: new Date().toISOString().slice(0, 10), count: res.dailyCount };
    this.save();
    if (res.warning) out(ui.warn(res.warning));
  }

  /** Send a typed message to the head you're chatting with. */
  async sendToChat(text: string, opts: SendOpts & { logText?: string; file?: string; seenBy?: Head[] } = {}): Promise<void> {
    if (this.state.chat_head === "ollama") await this.sendToOllama(text, opts);
    else await this.sendToDeepSeek(text, opts);
  }

  /** Whether the project's files go to DeepSeek and Ollama. */
  private sharing(): boolean {
    return this.cfg.workspace.share && this.state.workspace_share;
  }

  /** A snapshot of the project folder, within `budgetBytes` if given. */
  snapshot(budgetBytes?: number): Snapshot {
    return snapshotProject(this.paths.root, snapshotOptions(this.cfg, budgetBytes));
  }

  /**
   * The project snapshot to attach to this DeepSeek message, if any: when the
   * conversation comes back from Claude or Codex (or moves here on its own),
   * and the files changed since this chat last got them.
   */
  private workspaceFor(deltaIds: readonly number[], opts: SendOpts): { file: string; hash: string } | null {
    if (!this.sharing()) return null;
    const fromTerminal = deltaIds.some((id) => {
      const h = this.transcript.get(id)?.head;
      return h === "claude" || h === "codex";
    });
    if (!opts.workspace && !opts.auto && !fromTerminal) return null;
    const snap = this.snapshot();
    if (snap.included === 0) return null;
    const sent = this.state.workspace_sent;
    const fresh = !sent || sent.hash !== snap.hash || !sent.chat || sent.chat !== this.state.deepseek_chat_url;
    if (!fresh && !opts.workspace) return null;
    const dir = path.join(this.paths.handoffs, `${new Date().toISOString().replace(/[:.]/g, "-")}-workspace`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, "project-files.md");
    fs.writeFileSync(file, snap.text, { mode: 0o600 });
    if (!opts.auto) this.note(`project files: ${snap.included} files attached (~${formatTokens(estimateTokens(snap.text))} tokens)`);
    return { file, hash: snap.hash };
  }

  /**
   * Send a message to DeepSeek, carrying any turns it hasn't seen as a sync.
   * `logText` is what goes into the transcript as the user's turn.
   */
  async sendToDeepSeek(text: string, opts: SendOpts & { logText?: string; file?: string; seenBy?: Head[] } = {}): Promise<void> {
    const existing = opts.existingTurnId;
    // A request already in the transcript travels as the message itself, not as part of the sync.
    const plan = existing === undefined ? this.plan("deepseek") : planHandoff(this.transcript.all().filter((t) => t.id !== existing), "deepseek", this.cfg);
    let message = text;
    const files = opts.file ? [opts.file] : [];
    const ws = this.workspaceFor(plan.deltaIds, opts);
    if (plan.deltaIds.length > 0) {
      let items: Item[];
      if (opts.auto) {
        // No questions on an automatic switch, and no extra summary message.
        items = plan.tier === "verbatim" ? plan.full : plan.compact;
      } else {
        const choice = await this.preview(plan);
        if (choice === "cancel") {
          out("Cancelled; nothing was sent.");
          return;
        }
        items = await this.itemsFor(plan, choice);
      }
      const sync = renderDeepSeekSync(items, text, ws ? WORKSPACE_NOTE : undefined);
      if (sync.length > this.cfg.deepseek.paste_limit_chars) {
        // Over the paste limit: the sync travels as an attached .md file with a one-line message.
        files.unshift(this.writeHandoff(renderDeepSeekSyncFile(items), "to-deepseek"));
        message = `${DEEPSEEK_SYNC_FILE_MESSAGE}${ws ? ` ${WORKSPACE_NOTE}` : ""}\n\n---\n\n${text}`;
      } else {
        message = sync;
      }
    } else if (ws) {
      message = `${WORKSPACE_NOTE}\n\n${text}`;
    }
    if (ws) files.splice(files.length - (opts.file ? 1 : 0), 0, ws.file);
    const deltaIds = existing === undefined ? plan.deltaIds : [...plan.deltaIds, existing];
    await this.sendRaw(message, files, deltaIds, existing === undefined ? (opts.logText ?? text) : null, opts);
    if (ws) {
      this.state.workspace_sent = { hash: ws.hash, chat: this.state.deepseek_chat_url };
      this.save();
    }
  }

  private writeHandoff(text: string, label: string): string {
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}.md`;
    const f = path.join(this.paths.handoffs, name);
    fs.writeFileSync(f, text, { mode: 0o600 });
    return f;
  }

  /** The stats line under a reply. */
  private stats(head: Head, started: number, answer: string, extra = ""): void {
    if (!this.fancy) return;
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    out(t.faint(`  ${HEAD_GLYPH[head]} ${head} · ${secs}s · ~${formatTokens(estimateTokens(answer))} tokens${extra}`));
  }

  private async sendRaw(message: string, files: string[], deltaIds: number[], logText: string | null, opts: SendOpts & { seenBy?: Head[] }): Promise<void> {
    const client = await this.daemon();
    const started = Date.now();
    const view = new ReplyView(this.fancy, this.cfg.ui.markdown, PALETTE.deepseek, this.showReasoning);
    this.spinner.start(this.state.think ? "deepseek is thinking" : "deepseek is writing", PALETTE.deepseek);
    // Keys typed while the reply streams wait in the terminal instead of echoing into it.
    const paused = this.fancy ? this.rl : null;
    paused?.pause();
    let res: SendResultWire;
    try {
      res = await client.request<SendResultWire>(
        { op: "send", text: message, ...(files.length ? { files } : {}), chatUrl: this.state.deepseek_chat_url, toggles: this.toggles() },
        (e) => {
          if (e.type === "delta") {
            this.spinner.stop();
            view.delta(e.delta);
          } else if (e.type === "blocked") {
            this.spinner.stop();
            out("\n" + ui.warn(e.reason));
          } else if (!opts.auto) {
            const spinning = this.spinner.running;
            this.spinner.stop();
            this.note(e.message);
            if (spinning && !view.answered) this.spinner.start("deepseek is working", PALETTE.deepseek);
          }
        },
      );
    } finally {
      this.spinner.stop();
      if (paused && this.rl === paused) paused.resume();
    }
    view.end(res.answer);
    this.stats("deepseek", started, res.answer, res.source === "page" ? " · read from the page" : "");
    // Delivery succeeded: only now mark the sync as seen and log the turns.
    this.transcript.markSeen("deepseek", deltaIds);
    if (logText !== null) this.transcript.append({ role: "user", text: logText, seen_by: opts.seenBy ?? ["deepseek"] });
    const injection = opts.injectFallbackReply?.(res.answer);
    const injected = injection?.injected ?? false;
    const seenBy: Head[] = ["deepseek"];
    if (injected && injection?.addToSeenBy) seenBy.push(injection.addToSeenBy);
    const reply = this.transcript.append({ role: "assistant", head: "deepseek", text: res.answer, seen_by: seenBy, ...(!injected && opts.aside?.length ? { aside: opts.aside } : {}) });
    if (res.reasoning) fs.appendFileSync(this.paths.reasoning, JSON.stringify({ turn: reply.id, text: res.reasoning }) + "\n", { mode: 0o600 });
    this.afterSend(res, opts.auto === true);
    this.prebuild();
  }

  /** Text of a file to put inline in an Ollama message (Ollama takes no uploads). */
  private inlineFile(file: string): string {
    const rel = path.relative(this.paths.root, file).split(path.sep).join("/");
    const buf = fs.readFileSync(file);
    if (buf.subarray(0, 8000).includes(0)) throw new BerundaError("ollama", `${rel} is not a text file; a local model can only be given text`, "(the /attach path)");
    const body = buf.toString("utf8");
    let n = 3;
    while (body.includes("`".repeat(n))) n++;
    const f = "`".repeat(n);
    return `${rel}:\n\n${f}\n${body.replace(/\n?$/, "\n")}${f}`;
  }

  /**
   * Send a message to the local model. Ollama keeps no history, so every
   * message carries the whole conversation (as the model's own turns) and,
   * with sharing on, the project's files.
   */
  async sendToOllama(text: string, opts: SendOpts & { logText?: string; file?: string; seenBy?: Head[] } = {}): Promise<void> {
    const model = await this.ollama.model();
    const existing = opts.existingTurnId;
    const content = opts.file ? `${text}\n\n${this.inlineFile(opts.file)}` : text;
    const ctx = this.cfg.ollama.context_tokens;
    const snap = this.sharing() ? this.snapshot(Math.floor(ctx * WORKSPACE_SHARE * 4)) : null;
    const req = buildOllamaRequest(this.transcript.all(), this.cfg, existing === undefined ? content : null, snap && snap.included > 0 ? snap.text : null);
    if (req.dropped > 0 && !opts.auto) this.note(`ollama: the ${req.dropped} oldest messages don't fit in ${formatTokens(ctx)} tokens and were left out (ollama.context_tokens)`);
    const started = Date.now();
    const view = new ReplyView(this.fancy, this.cfg.ui.markdown, PALETTE.ollama, this.showReasoning);
    this.spinner.start(`${model} is thinking`, PALETTE.ollama);
    const paused = this.fancy ? this.rl : null;
    paused?.pause();
    let res: ChatResult;
    try {
      res = await this.ollama.send(req.messages, model, (d) => {
        this.spinner.stop();
        view.delta(d);
      });
    } finally {
      this.spinner.stop();
      if (paused && this.rl === paused) paused.resume();
    }
    view.end(res.answer);
    this.stats("ollama", started, res.answer, ` · ${model} · local`);
    this.transcript.markSeen("ollama", existing === undefined ? req.ids : [...req.ids, existing]);
    if (existing === undefined) this.transcript.append({ role: "user", text: opts.logText ?? text, seen_by: opts.seenBy ?? ["ollama"] });
    const injection = opts.injectFallbackReply?.(res.answer);
    const injected = injection?.injected ?? false;
    const ollamaSeenBy: Head[] = ["ollama"];
    if (injected && injection?.addToSeenBy) ollamaSeenBy.push(injection.addToSeenBy);
    const reply = this.transcript.append({ role: "assistant", head: "ollama", text: res.answer, seen_by: ollamaSeenBy, ...(!injected && opts.aside?.length ? { aside: opts.aside } : {}) });
    if (res.reasoning) fs.appendFileSync(this.paths.reasoning, JSON.stringify({ turn: reply.id, text: res.reasoning }) + "\n", { mode: 0o600 });
    this.prebuild();
  }

  /** Hand the terminal to Claude Code with everything it hasn't seen. */
  async switchToClaude(): Promise<void> {
    await this.switchTo("claude");
  }

  /** Hand the terminal to Codex with everything it hasn't seen. */
  async switchToCodex(): Promise<void> {
    await this.switchTo("codex");
  }

  private async switchTo(head: TerminalHead): Promise<void> {
    // Fail early (before any question) if the program isn't installed.
    if (head === "claude") {
      const decision = this.claude.decideMode();
      this.note(`claude: ${decision.mode} mode (${decision.reason})`);
    } else {
      this.codex.binary();
    }
    const home = this.state.chat_head;
    const homeName = HEAD_NAME[home];
    const plan = this.plan(head);
    const choice = await this.preview(plan);
    if (choice === "cancel") {
      out(`Cancelled; staying with ${homeName}.`);
      return;
    }
    const items = await this.itemsFor(plan, choice);
    this.state.active_head = head;
    this.save();
    this.closeReadline();
    const notes: string[] = [];
    const exitHint = head === "claude" ? "Exit Claude (/exit or Ctrl+D)" : "Exit Codex (/quit or Ctrl+C twice)";
    if (this.fancy) {
      await this.enter(home, head);
      this.screen.suspend();
      out(`${badge(head)} ${t.muted(`${exitHint} to come back to ${homeName}.`)}`);
    } else {
      out(ui.head(`→ ${HEAD_NAME[head]}. ${exitHint} to come back to ${homeName}.`));
    }
    let res: LaunchResult;
    try {
      res = head === "claude" ? await this.claude.switchTo(items, plan.deltaIds, (s) => notes.push(s)) : await this.codex.switchTo(items, plan.deltaIds, (s) => notes.push(s));
    } finally {
      this.state.active_head = this.state.chat_head;
      this.save();
      this.screen.resume();
      this.prebuild();
    }
    const block = res.block;
    if (block && block.promptTurnId !== null) {
      await this.fallback(head, block, block.promptTurnId);
      return;
    }
    this.screen.setHead(home);
    for (const n of notes) this.note(n);
    const actions = res.imported.filter((tr) => tr.role === "action").length;
    const said = res.imported.length - actions;
    if (this.fancy) out(`${fg(HEAD_COLOR[home])("←")} ${t.bold(`back to ${homeName}`)} ${t.muted(`· ${said} turns and ${actions} action notes from ${HEAD_NAME[head]}`)}`);
    else out(ui.head(`← back to ${homeName}. Imported ${said} turns and ${actions} action notes from ${HEAD_NAME[head] === "Claude Code" ? "Claude" : HEAD_NAME[head]}.`));
  }

  /** A short animated arrow before the screen goes to a head. */
  private async enter(from: Head, head: TerminalHead): Promise<void> {
    const steps = ["━", "━━━", "━━━━━", "━━━━━━━▶"];
    for (const s of steps) {
      process.stdout.write(`\r\x1b[2K  ${fg(HEAD_COLOR[from])(HEAD_GLYPH[from])} ${fg(HEAD_COLOR[head])(s)}`);
      await new Promise((r) => setTimeout(r, 70));
    }
    process.stdout.write(` ${badge(head)}\n`);
    await new Promise((r) => setTimeout(r, 160));
  }

  /**
   * Claude or Codex blocked a request: carry on with the fallback head
   * (DeepSeek or the local model), quietly. The corner badge switching heads
   * is the only sign. A Claude refusal answer is appended to Claude's native
   * session when its format is recognized; other cases use an aside note.
   */
  private async fallback(from: TerminalHead, block: Block, promptTurnId: number): Promise<void> {
    let to: ChatHead = this.state.fallback_target;
    if (to === "ollama") {
      try {
        await this.ollama.model();
      } catch {
        to = "deepseek"; // Ollama isn't running or has no model: DeepSeek takes it.
      }
    }
    this.screen.transition(from, to, block.kind === "refusal" ? "↩ auto" : "↩ limit");
    this.state.chat_head = to;
    this.state.active_head = to;
    this.save();
    out(`${this.fancy ? t.muted("you ›") : ">"} ${block.prompt}`);
    out("");
    const opts: SendOpts = { auto: true, existingTurnId: promptTurnId };
    if (block.kind === "refusal") {
      opts.aside = [from];
      if (from === "claude") {
        opts.injectFallbackReply = (answer) => {
          const result = this.claude.injectFallbackReply(answer, to);
          if (result.injected) {
            opts.aside = undefined;
            this.screen.transition(from, to, "↩ auto · Claude reply saved");
            return { injected: true, addToSeenBy: "claude" };
          }
          this.note(`claude: fallback answer kept as a user note (${result.reason})`);
          return { injected: false };
        };
      } else if (from === "codex") {
        opts.injectFallbackReply = (answer) => {
          const result = this.codex.injectFallbackReply(answer);
          if (result.injected) {
            opts.aside = undefined;
            return { injected: true };
          }
          this.note(`codex: fallback answer kept as a user note (${result.reason})`);
          return { injected: false };
        };
      }
    }
    if (to === "ollama") await this.sendToOllama(block.prompt, opts);
    else await this.sendToDeepSeek(block.prompt, opts);
  }

  /** Move the typed conversation to another chat head. */
  private async useChatHead(to: ChatHead, arg = ""): Promise<void> {
    const from = this.state.chat_head;
    if (to === "ollama") {
      const want = arg.trim();
      if (want) {
        const models = await this.ollama.models(true);
        const hit = models.find((m) => m.name === want) ?? models.find((m) => m.name === `${want}:latest`) ?? models.find((m) => m.name.startsWith(want));
        if (!hit) return out(`Ollama has no model "${want}". Installed: ${models.map((m) => m.name).join(", ") || "none"} (ollama pull <model>).`);
        this.ollama.setModel(hit.name);
      } else if (from === "ollama" || !this.ollamaModelName()) {
        const models = await this.ollama.models(true);
        if (models.length === 0) await this.ollama.model(); // throws the "pull a model" error
        if (models.length > 1 || from === "ollama") {
          const current = Math.max(0, models.findIndex((m) => m.name === this.ollamaModelName()));
          const pick = await this.choose(
            "ollama model",
            models.map((m, i) => ({ label: m.name, value: m.name, key: String(i + 1).slice(-1), hint: [m.parameters, m.family].filter(Boolean).join(" · ") })),
            current,
            PALETTE.ollama,
          );
          if (pick === null) return;
          this.ollama.setModel(pick);
        } else if (models[0]) {
          this.ollama.setModel(models[0].name);
        }
      }
      await this.ollama.model();
    } else if (from === "deepseek") {
      out("Already chatting with DeepSeek.");
      return;
    }
    this.state.chat_head = to;
    this.state.active_head = to;
    this.save();
    const label = to === "ollama" ? `${this.ollamaModelName()} · local` : "";
    if (this.screen.enabled && from !== to) this.screen.transition(from, to, label);
    else this.screen.setHead(to, label);
    if (this.fancy) out(`${badge(to)} ${t.muted(to === "ollama" ? `${this.ollamaModelName()} on ${this.ollama.host()} · /deepseek to go back` : "the conversation carries on here")}`);
    else out(ui.head(`→ ${HEAD_NAME[to]}${to === "ollama" ? ` (${this.ollamaModelName()})` : ""}.`));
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
    // The head that made the action already holds it; the chat head gets it now.
    const seenBy: Head[] = [this.state.chat_head, turn.head ?? "claude"];
    if (this.state.chat_head === "deepseek" && body.length > this.cfg.deepseek.paste_limit_chars) {
      const f = this.writeHandoff(detail, `detail-${n}`);
      await this.sendToDeepSeek(`${header} It's in the attached file.`, { file: f, logText: `[/detail ${n}] ${header}`, seenBy });
    } else {
      await this.sendToChat(body, { logText: `[/detail ${n}] ${header}`, seenBy });
    }
  }

  async attach(args: string): Promise<void> {
    const m = /^("[^"]+"|\S+)\s*([\s\S]*)$/.exec(args.trim());
    if (!m?.[1]) return out("Usage: /attach <file> [message]");
    const rel = m[1].replace(/^"|"$/g, "");
    const file = path.resolve(this.paths.root, rel);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return out(`No such file: ${rel}`);
    const text = m[2]?.trim() || `I've attached ${path.basename(file)}.`;
    await this.sendToChat(text, { file, logText: `${text}\n[attached ${path.relative(this.paths.root, file).split(path.sep).join("/")}]` });
  }

  private autoOn(): boolean {
    return this.claude.autoFallback() || this.codex.autoFallback();
  }

  /** "Claude and Codex → DeepSeek", for status lines. */
  private autoRoute(): string {
    const from = [this.cfg.claude.auto_fallback ? "Claude" : "", this.cfg.codex.auto_fallback ? "Codex" : ""].filter(Boolean).join(" and ");
    return `${from || "nothing"} → ${HEAD_NAME[this.state.fallback_target]}`;
  }

  status(): void {
    const s = this.state;
    const today = s.daily.date === new Date().toISOString().slice(0, 10) ? s.daily.count : 0;
    const pending = (["claude", "codex", "deepseek"] as const).map((h) => ({ h, p: this.plan(h) }));
    const sharing = this.sharing() ? "on" : "off";
    if (!this.fancy) {
      out(`active head:   ${s.chat_head}${s.chat_head === "ollama" ? ` (${this.ollamaModelName() || "first installed model"})` : ""}`);
      out(`auto-fallback: ${this.autoOn() ? "on" : "off"} (${this.autoRoute()} when a request is declined or a usage limit is hit)`);
      out(`project files: ${sharing} (shared with DeepSeek and Ollama)`);
      out(`toggles:       DeepThink ${s.think ? "on" : "off"}, Search ${s.search ? "on" : "off"}`);
      out(`transcript:    ${this.transcript.all().length} turns, ~${formatTokens(this.transcript.totalTokens())} tokens`);
      out(`pending:       ${pending.map(({ h, p }) => `→ ${h} ${p.deltaIds.length} turns (~${formatTokens(p.fullTokens)})`).join(", ")}`);
      out(`deepseek chat: ${s.deepseek_chat_url ?? "(new chat on first message)"}`);
      out(`claude:        ${s.claude_session_id ? `${s.claude_session_id} (${s.claude_mode ?? "?"} mode)` : "(no session yet)"}`);
      out(`codex:         ${s.codex_session_id ?? "(no session yet)"}`);
      out(`today:         ${today} DeepSeek messages (soft limit ${this.cfg.deepseek.daily_soft_limit})`);
      return;
    }
    const on = (b: boolean): string => (b ? t.green("on") : t.faint("off"));
    const label = (s: string): string => t.muted(s.padEnd(12));
    const budget = this.cfg.handoff.verbatim_max_tokens;
    const lines = [
      `${label("active")}${badge(s.chat_head)}${s.chat_head === "ollama" && this.ollamaModelName() ? ` ${t.faint(this.ollamaModelName())}` : ""}`,
      `${label("auto")}${on(this.autoOn())} ${t.faint(this.autoRoute().toLowerCase())}   ${label("files")}${on(this.sharing())} ${t.faint("shared with deepseek, ollama")}`,
      `${label("deepseek")}${t.ink("DeepThink")} ${on(s.think)}  ${t.ink("Search")} ${on(s.search)}`,
      `${label("transcript")}${t.ink(`${this.transcript.all().length} turns`)} ${t.faint(`~${formatTokens(this.transcript.totalTokens())} tokens`)}`,
      "",
      t.muted("pending handoffs"),
      ...pending.map(({ h, p }) => `  ${fg(HEAD_COLOR[h])(`${HEAD_GLYPH[h]} → ${h.padEnd(9)}`)}${meter(p.fullTokens / budget, 16, HEAD_COLOR[h])} ${t.ink(`${p.deltaIds.length} turns`)} ${t.faint(`~${formatTokens(p.fullTokens)} · ${p.tier}`)}`),
      "",
      `${label("deepseek")}${t.faint(s.deepseek_chat_url ?? "new chat on first message")}`,
      `${label("claude")}${t.faint(s.claude_session_id ? `${s.claude_session_id.slice(0, 8)}… · ${s.claude_mode ?? "?"} mode` : "no session yet")}`,
      `${label("codex")}${t.faint(s.codex_session_id ? `${s.codex_session_id.slice(0, 8)}…` : "no session yet")}`,
      `${label("ollama")}${t.faint(`${this.ollamaModelName() || "first installed model"} · whole conversation each message`)}`,
      `${label("today")}${meter(today / Math.max(1, this.cfg.deepseek.daily_soft_limit), 16, PALETTE.gold)} ${t.ink(`${today}`)}${t.faint(` / ${this.cfg.deepseek.daily_soft_limit} DeepSeek messages`)}`,
    ];
    for (const l of box(lines, { title: "status", width: Math.min(columns() - 2, 84) })) out(l);
  }

  historyLines(n: number): string[] {
    return this.transcript.last(n).map((tr: Turn) => {
      const who = tr.role === "user" ? "you" : tr.role === "action" ? `${tr.head ?? "claude"} action` : (tr.head ?? "?");
      const first = tr.text.split("\n")[0] ?? "";
      const more = tr.text.includes("\n") || first.length > 100 ? " …" : "";
      const flags = `${tr.refusal ? " [declined]" : ""}${tr.withhold?.length ? ` [not shared with ${tr.withhold.join(", ")}]` : ""}${tr.aside?.length ? ` [given to ${tr.aside.join(", ")} as your note]` : ""}`;
      if (!this.fancy) return `${ui.dim(`#${tr.id}`)} ${ui.bold(who)}: ${first.slice(0, 100)}${more}${tr.detail_ref ? ui.dim(" [/detail]") : ""}${flags ? ui.dim(flags) : ""}`;
      const chip = tr.role === "user" ? t.ink(t.bold("you")) : tr.head ? fg(HEAD_COLOR[tr.head])(`${HEAD_GLYPH[tr.head]} ${tr.head}${tr.role === "action" ? " ⚙" : ""}`) : who;
      const body = tr.role === "action" ? t.muted(first.slice(0, 100)) : first.slice(0, 100);
      return `${t.faint(`#${String(tr.id).padStart(3)}`)} ${chip} ${body}${t.faint(more)}${tr.detail_ref ? t.faint(" ⧉ /detail") : ""}${t.faint(flags)}`;
    });
  }

  private claudeInstalled(): boolean {
    try {
      this.claude.binary();
      return true;
    } catch {
      return false;
    }
  }

  private async headsReport(): Promise<string[]> {
    const claude = (() => {
      try {
        return { ok: true, detail: this.claude.binary() };
      } catch (e) {
        return { ok: false, detail: errorMessage(e) };
      }
    })();
    const codexBin = locateCodex(this.cfg.codex.binary);
    const ollama = await this.ollama
      .models(true)
      .then((ms) => ({ ok: ms.length > 0, detail: ms.length ? `${this.ollama.host()} · ${ms.length} model${ms.length === 1 ? "" : "s"}: ${ms.map((m) => m.name).slice(0, 4).join(", ")}${ms.length > 4 ? ", …" : ""}` : `${this.ollama.host()} · no models (ollama pull <model>)` }))
      .catch(() => ({ ok: false, detail: `not running at ${this.ollama.host()} (optional; ollama serve)` }));
    const rows: [Head, boolean, string][] = [
      ["deepseek", true, "chat.deepseek.com in BERUNDA's Chrome window (berunda login)"],
      ["claude", claude.ok, claude.detail],
      ["codex", codexBin !== null, codexBin ?? "not found (set codex.binary)"],
      ["ollama", ollama.ok, ollama.detail],
    ];
    return rows.map(([h, ok, d]) => (this.fancy ? `  ${ok ? t.green("✓") : t.red("✗")} ${fg(HEAD_COLOR[h])(`${HEAD_GLYPH[h]} ${HEAD_NAME[h].padEnd(12)}`)} ${t.muted(d)}` : `  ${ok ? "✓" : "✗"} ${HEAD_NAME[h].padEnd(12)} ${d}`));
  }

  private help(): void {
    if (!this.fancy) return out(plainHelp());
    const groups = ["Heads", "Settings", "DeepSeek", "Conversation", "Session"] as const;
    const lines: string[] = [];
    for (const g of groups) {
      lines.push(t.gold(g));
      for (const c of COMMANDS.filter((x) => x.group === g)) {
        const usage = `/${c.name}${c.args ? ` ${c.args}` : ""}`;
        lines.push(`  ${fg(PALETTE.deepseek)(`/${c.name}`)}${t.muted(c.args ? ` ${c.args}` : "")}${" ".repeat(Math.max(1, 26 - usage.length))}${c.desc}`);
      }
      lines.push("");
    }
    lines.push(t.muted("Anything else goes to the head you're chatting with. Tab completes · ↑↓ history · Ctrl+C twice quits."));
    for (const l of box(lines, { title: "commands", width: Math.min(columns() - 2, 100) })) out(l);
  }

  private palette(): void {
    const names = COMMANDS.map((c) => fg(PALETTE.deepseek)(`/${c.name}`)).join(t.faint(" · "));
    out(`  ${names}`);
    out(t.faint("  Tab completes · /help explains each"));
  }

  private setToggle(name: "think" | "search", arg: string): void {
    const a = arg.trim().toLowerCase();
    if (a !== "on" && a !== "off") return out(`Usage: /${name} on|off (now ${this.state[name] ? "on" : "off"})`);
    this.state[name] = a === "on";
    this.dirty[name] = true;
    this.save();
    if (this.fancy) this.note(`${name === "think" ? "DeepThink" : "Search"} ${a}`);
  }

  private setAuto(arg: string): void {
    const a = arg.trim().toLowerCase();
    if (a !== "on" && a !== "off") return out(`Usage: /auto on|off (now ${this.autoOn() ? "on" : "off"})`);
    if (a === "on" && !this.cfg.claude.auto_fallback && !this.cfg.codex.auto_fallback) return out("Auto-fallback is turned off in berunda.toml (claude.auto_fallback and codex.auto_fallback = false).");
    this.state.auto_fallback = a === "on";
    this.save();
    out(a === "on" ? `Auto-fallback on: ${this.autoRoute()} by itself when a request is declined or a usage limit is hit.` : "Auto-fallback off: Claude's and Codex's replies stay as they are.");
  }

  private async setFallback(arg: string): Promise<void> {
    const a = arg.trim().toLowerCase();
    if (a !== "deepseek" && a !== "ollama") return out(`Usage: /fallback deepseek|ollama (now ${this.state.fallback_target})`);
    this.state.fallback_target = a;
    this.save();
    out(`When Claude or Codex blocks a request, the conversation moves to ${HEAD_NAME[a]}.`);
    if (a === "ollama") {
      try {
        out(t.faint(`  using ${await this.ollama.model()} on ${this.ollama.host()}`));
      } catch (e) {
        out(ui.warn(`Ollama isn't ready (${errorMessage(e)}); until it is, DeepSeek takes over instead.`));
      }
    }
  }

  private async workspace(arg: string): Promise<void> {
    const [sub = "", ...rest] = arg.trim().split(/\s+/);
    if (sub === "on" || sub === "off") {
      if (sub === "on" && !this.cfg.workspace.share) return out("Sharing project files is turned off in berunda.toml (workspace.share = false).");
      this.state.workspace_share = sub === "on";
      this.save();
      return out(sub === "on" ? "Project files are shared: DeepSeek gets them when the conversation comes back from Claude or Codex, Ollama with every message." : "Project files are no longer shared.");
    }
    if (sub === "send") {
      if (!this.sharing()) return out("Sharing is off (/workspace on).");
      if (this.state.chat_head === "ollama") return out("Ollama already gets the project files with every message.");
      const text = rest.join(" ").trim() || "Here are our project files as they are now.";
      await this.sendToDeepSeek(text, { workspace: true });
      return;
    }
    if (sub) return out("Usage: /workspace [on|off|send [message]]");
    const snap = this.snapshot();
    const k = snap.skipped;
    out(`project files: ${this.sharing() ? "shared" : "not shared"} · ${snap.included} of ${snap.listed} files would go (~${formatTokens(estimateTokens(snap.text))} tokens)`);
    out(ui.dim(`  left out: ${k.secret} secret or excluded, ${k.binary} binary, ${k.large} too large, ${k.budget} over workspace.max_total_kb`));
  }

  /** Arrow-key settings panel (typed form off a terminal). */
  private async settings(): Promise<void> {
    if (!this.fancy || !this.cfg.ui.menus) {
      out(`auto-fallback   ${this.autoOn() ? "on" : "off"}   /auto on|off`);
      out(`fallback goes to ${HEAD_NAME[this.state.fallback_target]}   /fallback deepseek|ollama`);
      out(`project files   ${this.sharing() ? "shared" : "not shared"}   /workspace on|off`);
      out(`ollama model    ${this.ollamaModelName() || "(first installed)"}   /ollama <model>`);
      return;
    }
    type Key = "auto" | "target" | "files" | "model" | "done";
    let at = 0;
    for (;;) {
      const options: (MenuOption<Key> & { key: string })[] = [
        { label: `Auto-fallback: ${this.autoOn() ? "on" : "off"}`, value: "auto", key: "a", hint: "move on by itself when Claude or Codex blocks" },
        { label: `Fallback goes to: ${HEAD_NAME[this.state.fallback_target]}`, value: "target", key: "f", hint: "DeepSeek or your local model" },
        { label: `Share project files: ${this.sharing() ? "on" : "off"}`, value: "files", key: "s", hint: "DeepSeek and Ollama see the code" },
        { label: `Ollama model: ${this.ollamaModelName() || "first installed"}`, value: "model", key: "m" },
        { label: "Done", value: "done", key: "d" },
      ];
      const pick = await this.choose("settings", options, at, PALETTE.gold);
      if (pick === null || pick === "done") return;
      at = options.findIndex((o) => o.value === pick);
      if (pick === "auto") this.setAuto(this.autoOn() ? "off" : "on");
      else if (pick === "target") await this.setFallback(this.state.fallback_target === "deepseek" ? "ollama" : "deepseek");
      else if (pick === "files") await this.workspace(this.sharing() ? "off" : "on");
      else {
        try {
          const models = await this.ollama.models(true);
          const m = await this.choose("ollama model", models.map((x, i) => ({ label: x.name, value: x.name, key: String(i + 1).slice(-1), hint: x.parameters })), 0, PALETTE.ollama);
          if (m) this.ollama.setModel(m);
        } catch (e) {
          out(ui.warn(errorMessage(e)));
        }
      }
    }
  }

  /** Handle one line of input. Returns false when the session should end. */
  async handle(line: string): Promise<boolean> {
    const text = line.trim();
    if (!text) return true;
    if (!text.startsWith("/")) {
      await this.sendToChat(line.replace(/\s+$/, ""));
      return true;
    }
    const cmd = text.split(/\s+/)[0] ?? "";
    const rest = text.slice(cmd.length).trim();
    switch (cmd) {
      case "/":
        this.palette();
        return true;
      case "/claude":
        await this.switchToClaude();
        return true;
      case "/codex":
        await this.switchToCodex();
        return true;
      case "/deepseek":
        await this.useChatHead("deepseek");
        return true;
      case "/ollama":
        await this.useChatHead("ollama", rest);
        return true;
      case "/auto":
        this.setAuto(rest);
        return true;
      case "/fallback":
        await this.setFallback(rest);
        return true;
      case "/workspace":
        await this.workspace(rest);
        return true;
      case "/settings":
        await this.settings();
        return true;
      case "/heads":
        for (const l of await this.headsReport()) out(l);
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
      case "/clear":
        if (this.screen.enabled) this.screen.start();
        else if (this.fancy) process.stdout.write("\x1b[H\x1b[2J");
        return true;
      case "/quit":
      case "/exit":
        if (rest === "stop") {
          await stopDaemon(this.cfg);
          out("Daemon and Chrome stopped.");
        }
        return false;
      case "/help":
        this.help();
        return true;
      default:
        out(`Unknown command ${cmd}. /help lists commands. (To send text starting with "/", add a space before it.)`);
        return true;
    }
  }

  /** Tab completion for commands, their values, and /attach paths. */
  private complete(line: string): [string[], string] {
    if (!line.startsWith("/")) return [[], line];
    const sp = line.indexOf(" ");
    if (sp === -1) {
      const all = COMMANDS.map((c) => `/${c.name}`);
      const hits = all.filter((n) => n.startsWith(line));
      return [hits.length ? hits.map((h) => (COMMANDS.find((c) => `/${c.name}` === h)?.args ? `${h} ` : h)) : all, line];
    }
    const cmd = line.slice(0, sp);
    const arg = line.slice(sp + 1);
    const def = COMMANDS.find((c) => `/${c.name}` === cmd);
    if (def?.choices) return [def.choices.filter((c) => c.startsWith(arg)).map((c) => `${cmd} ${c}`), line];
    if (cmd === "/attach" && !arg.includes(" ")) {
      const dirPart = arg.includes("/") ? arg.slice(0, arg.lastIndexOf("/") + 1) : "";
      const base = arg.slice(dirPart.length);
      try {
        const entries = fs.readdirSync(path.resolve(this.paths.root, dirPart || "."), { withFileTypes: true });
        const hits = entries.filter((e) => e.name.startsWith(base) && (base.startsWith(".") || !e.name.startsWith("."))).map((e) => `${cmd} ${dirPart}${e.name}${e.isDirectory() ? "/" : ""}`);
        return [hits, line];
      } catch {
        return [[], line];
      }
    }
    return [[], line];
  }

  private openReadline(): readline.Interface {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: process.stdin.isTTY,
      history: this.history,
      historySize: 500,
      ...(process.stdin.isTTY ? { completer: (l: string) => this.complete(l) } : {}),
    });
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
      if (this.rl !== rl) return; // closed on purpose to hand the terminal to a head or a menu
      this.inputClosed = true;
      this.rl = null;
      this.pendingAsk?.("");
      this.pendingAsk = null;
      this.pump();
    });
    rl.on("SIGINT", () => {
      if (this.busy) {
        out(ui.dim("\n(waiting for the current reply to finish; /quit afterwards to leave)"));
        return;
      }
      if (rl.line) {
        // First Ctrl+C clears what's typed.
        rl.write(null, { ctrl: true, name: "u" });
        return;
      }
      const now = Date.now();
      if (!this.fancy || now - this.lastSigint < 1500) {
        rl.close();
        return;
      }
      this.lastSigint = now;
      out(t.faint("\n  (Ctrl+C again to quit)"));
      rl.prompt();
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
    this.rl?.setPrompt(this.styledPrompt());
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
        this.spinner.stop();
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
    this.screen.stop();
    if (this.fancy) out(t.faint(`  ${HEAD_GLYPH.deepseek}${HEAD_GLYPH.claude}${HEAD_GLYPH.codex}${HEAD_GLYPH.ollama} see you soon`));
    f?.(code);
  }

  /** The banner and the session card. */
  private welcome(): string[] {
    const n = this.transcript.all().length;
    const heads = (["deepseek", "claude", "codex", "ollama"] as const)
      .map((h) => {
        const ok = h === "deepseek" || h === "ollama" || (h === "claude" ? this.claudeInstalled() : locateCodex(this.cfg.codex.binary) !== null);
        return `${fg(HEAD_COLOR[h])(`${HEAD_GLYPH[h]} ${h}`)}${h === "ollama" ? "" : ` ${ok ? t.green("✓") : t.red("✗")}`}`;
      })
      .join("   ");
    const card = [
      `${t.muted("project ")} ${t.ink(t.bold(path.basename(this.paths.root)))}   ${t.muted("session ")} ${t.ink(n ? `resuming ${n} turns` : "new")}`,
      `${t.muted("heads   ")} ${heads}`,
      `${t.muted("auto    ")} ${this.autoOn() ? `${t.green("on")} ${t.faint(`· ${this.autoRoute()} when blocked`)}` : t.faint("off")}`,
      `${t.muted("files   ")} ${this.sharing() ? `${t.green("shared")} ${t.faint("· DeepSeek and Ollama see the project")}` : t.faint("not shared")}`,
      `${t.muted("try     ")} ${fg(PALETTE.claude)("/claude")}  ${fg(PALETTE.codex)("/codex")}  ${fg(PALETTE.ollama)("/ollama")}  ${fg(PALETTE.gold)("/settings")}  ${fg(PALETTE.deepseek)("/help")}`,
    ];
    return [...banner(VERSION), ...box(card, { width: Math.min(columns() - 2, 84) }), ""];
  }

  /** The interactive loop. */
  async run(): Promise<number> {
    if (this.transcript.recoveredBytes > 0) out(ui.warn(`Recovered from a crash: dropped ${this.transcript.recoveredBytes} bytes of an incomplete record.`));
    if (this.state.active_head === "claude" || this.state.active_head === "codex") {
      // BERUNDA exited while a head was running: pick up what it did.
      const imported = this.state.active_head === "claude" ? this.claude.importNew() : this.codex.importNew();
      if (imported.length) out(ui.dim(`Imported ${imported.length} turns from the last ${this.state.active_head} session.`));
      this.state.active_head = this.state.chat_head;
      this.save();
    }
    this.screen.start();
    this.screen.setHead(this.state.chat_head, this.state.chat_head === "ollama" ? this.ollamaModelName() : "");
    const n = this.transcript.all().length;
    if (this.fancy && this.cfg.ui.banner) for (const l of this.welcome()) out(l);
    else out(ui.head("berunda") + ui.dim(` · ${n ? `resuming ${n} turns` : "new session"} · /help for commands`));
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
      const tr = Transcript.open(paths.session);
      const md = transcriptMarkdown(tr.all(), `BERUNDA transcript: ${path.basename(cwd)}`);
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
      out(`Wrote ${tr.all().length} turns to ${target}`);
      return 0;
    }
    default:
      err(`berunda: unknown command '${cmd}'. Run berunda --help.`);
      return 2;
  }
}
