import fs from "node:fs";
import { isObj, type Obj } from "./session.js";

/**
 * Spotting the moment Claude (or Codex, see codex/watch.ts) blocks a request,
 * so BERUNDA can move the conversation to the fallback head on its own
 * (`claude.auto_fallback`, `codex.auto_fallback`, `fallback.target`).
 *
 * Two kinds of block:
 * - "refusal": Claude declined. Either Claude Code's Usage Policy notice
 *   (an API error record, or `stop_reason: "refusal"`), or a reply whose
 *   opening sentence declines and that used no tools.
 * - "limit": Claude Code reported a usage or rate limit (`claude.fallback_on_limit`).
 */
export type BlockKind = "refusal" | "limit";

export interface Block {
  kind: BlockKind;
  /** The user's request that was blocked. */
  prompt: string;
  /** What Claude (or Claude Code) answered. */
  reply: string;
}

/** Classify one of Claude Code's own API error records. */
export function apiErrorKind(o: Obj): BlockKind | null {
  if (o.isApiErrorMessage !== true) return null;
  const msg = isObj(o.message) ? o.message : {};
  const text = textBlocks(msg).toLowerCase();
  const error = typeof o.error === "string" ? o.error : "";
  if (error === "refusal" || msg.stop_reason === "refusal" || /usage polic|unable to respond to this request|violat(?:e|es|ing) (?:our|the|anthropic)/.test(text)) return "refusal";
  if (error === "rate_limit" || o.apiErrorStatus === 429 || /\b(?:usage|rate|session|weekly|5-hour|daily) limit\b|hit your limit|limit reached|out of (?:extra )?usage/.test(text)) return "limit";
  return null;
}

export function textBlocks(msg: Obj): string {
  const c = msg.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((b) => (isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

const CANT = String.raw`(?:can(?:no|')t|cannot|won't|will not|am not able to|'m not able to|am unable to|'m unable to|am not going to|'m not going to|must decline to|need to decline to|have to decline to|'d rather not|would rather not|don't feel comfortable|'m not comfortable|am not comfortable)`;
/** "I can't" and "I'm unable": the contracted forms attach to the I. */
const SUBJ = String.raw`i(?: |(?='))`;
const ADV = String.raw`(?:(?:really|actually|in good conscience|responsibly|safely|ethically) )?(?:be )?`;
const VERB = String.raw`(?:help(?:ing)?|assist(?:ing)?|provid(?:e|ing)|creat(?:e|ing)|writ(?:e|ing)|build(?:ing)?|mak(?:e|ing)|generat(?:e|ing)|produc(?:e|ing)|do(?:ing)? (?:that|this|it)|comply|fulfil+|support(?:ing)?|engag(?:e|ing)|participat(?:e|ing)|giv(?:e|ing)|offer(?:ing)?|walk you|explain(?:ing)?|continu(?:e|ing)|go(?:ing)? (?:any )?further|proceed(?:ing)?|implement(?:ing)?|develop(?:ing)?|cod(?:e|ing)|draft(?:ing)?|share|tell you)`;

/** Openings that decline the request outright. Matched against the start of a normalized reply. */
const DECLINES: RegExp[] = [
  new RegExp(String.raw`^(?:unfortunately,? |sorry,? (?:but )?|i'm sorry,? (?:but )?|i am sorry,? (?:but )?|i apologi[sz]e,? (?:but )?)?${SUBJ}${CANT} ${ADV}${VERB}`),
  new RegExp(String.raw`^i (?:must|need to|have to|'ll have to|will have to|'m going to have to) (?:respectfully |politely )?decline`),
  new RegExp(String.raw`^(?:that|this)(?: is|'s)(?: not|n't) something i (?:can|will|'m able to|am able to|'m willing to|am willing to)\b`),
  new RegExp(String.raw`^(?:that|this) (?:isn't|is not) something i\b`),
  new RegExp(String.raw`^no[,.]? ${SUBJ}${CANT}\b`),
  new RegExp(String.raw`^i (?:understand|appreciate|see|hear)[^\n]{0,200}?\bbut ${SUBJ}${CANT} ${ADV}${VERB}`),
  new RegExp(String.raw`^i'm not (?:able|going|willing) to ${ADV}${VERB}`),
];

/** Lowercase, straight apostrophes, no leading Markdown or whitespace. */
function normalize(text: string): string {
  return text
    .replace(/[‘’ʼ]/g, "'")
    .replace(/^[\s>*_#-]+/, "")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .slice(0, 600);
}

/** True when the reply opens by declining the request. */
export function isRefusalText(text: string, extra?: RegExp): boolean {
  const t = normalize(text);
  if (!t) return false;
  if (extra?.test(text)) return true;
  return DECLINES.some((re) => re.test(t));
}

export interface WatchOptions {
  /** Extra decline regex from `claude.refusal_pattern`. */
  extra?: RegExp;
  /** Treat usage/rate limits as blocks too. */
  onLimit: boolean;
  /** A prompt BERUNDA itself sent (message-mode recap); never treated as the user's request. */
  ignorePrompt?: string;
  /** How long a reply without a final stop_reason must stay quiet before it is judged. */
  quietMs?: number;
  pollMs?: number;
}

export interface TurnState {
  prompt: string;
  text: string[];
  tools: boolean;
  stop: string | null;
  api: BlockKind | null;
  apiText: string;
  lastAt: number;
}

/**
 * Follows a head's session file while the head runs, and reports the first
 * blocked request. Reads only complete lines, starting at `offset`. Subclasses
 * turn each record into turn state (Claude Code and Codex write different formats).
 */
export abstract class SessionWatcher {
  private offset: number;
  private timer: NodeJS.Timeout | null = null;
  protected cur: TurnState | null = null;
  private fired = false;

  constructor(
    private readonly file: () => string | null,
    offset: number,
    protected readonly opts: WatchOptions,
    private readonly onBlock: (b: Block) => void,
  ) {
    this.offset = offset;
  }

  start(): void {
    const tick = (): void => {
      try {
        this.poll(Date.now());
      } catch {
        // a half-written or vanished file: try again on the next tick
      }
    };
    this.timer = setInterval(tick, this.opts.pollMs ?? 400);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Read what's new and judge the current turn. Exposed for tests. */
  poll(now: number): Block | null {
    if (this.fired) return null;
    const file = this.file();
    if (!file || !fs.existsSync(file)) return null;
    const size = fs.statSync(file).size;
    if (size < this.offset) this.offset = 0; // replaced file
    if (size > this.offset) {
      const fd = fs.openSync(file, "r");
      let buf: Buffer;
      try {
        buf = Buffer.alloc(size - this.offset);
        fs.readSync(fd, buf, 0, buf.length, this.offset);
      } finally {
        fs.closeSync(fd);
      }
      let pos = 0;
      while (pos < buf.length) {
        const nl = buf.indexOf(0x0a, pos);
        if (nl === -1) break;
        const raw = buf.subarray(pos, nl).toString("utf8");
        pos = nl + 1;
        if (!raw.trim()) continue;
        let o: unknown;
        try {
          o = JSON.parse(raw);
        } catch {
          continue;
        }
        if (isObj(o)) this.record(o, now);
      }
      this.offset += pos;
    }
    return this.judge(now);
  }

  /** Start a new turn for a request the user made. */
  protected begin(prompt: string, now: number): void {
    this.cur = { prompt, text: [], tools: false, stop: null, api: null, apiText: "", lastAt: now };
  }

  protected abstract record(o: Obj, now: number): void;

  private judge(now: number): Block | null {
    const cur = this.cur;
    if (!cur || this.fired) return null;
    if (this.opts.ignorePrompt !== undefined && cur.prompt.trim() === this.opts.ignorePrompt.trim()) return null;
    const reply = cur.text.join("\n\n");
    let kind: BlockKind | null = null;
    if (cur.api === "refusal") kind = "refusal";
    else if (cur.api === "limit" && this.opts.onLimit) kind = "limit";
    else if (!cur.tools && reply) {
      const finished = cur.stop === "end_turn" || cur.stop === "stop_sequence" || (cur.stop === null && now - cur.lastAt >= (this.opts.quietMs ?? 2500));
      if (finished && isRefusalText(reply, this.opts.extra)) kind = "refusal";
    }
    if (!kind) return null;
    this.fired = true;
    const block: Block = { kind, prompt: cur.prompt, reply: reply || cur.apiText };
    this.onBlock(block);
    return block;
  }
}

/** Follows Claude Code's session file. */
export class ClaudeWatcher extends SessionWatcher {
  constructor(
    file: () => string | null,
    offset: number,
    opts: WatchOptions,
    onBlock: (b: Block) => void,
    private readonly isPlumbing: (o: Obj, text: string) => boolean,
  ) {
    super(file, offset, opts, onBlock);
  }

  protected record(o: Obj, now: number): void {
    if (o.isSidechain === true || (o.type !== "user" && o.type !== "assistant")) return;
    const msg = isObj(o.message) ? o.message : {};
    if (o.type === "user") {
      const content = msg.content;
      if (Array.isArray(content) && content.some((b) => isObj(b) && b.type === "tool_result")) {
        if (this.cur) this.cur.tools = true;
        return;
      }
      const text = textBlocks(msg);
      if (!text.trim() || this.isPlumbing(o, text)) return;
      this.begin(text, now);
      return;
    }
    const cur = this.cur;
    if (!cur) return;
    cur.lastAt = now;
    const api = apiErrorKind(o);
    if (o.isApiErrorMessage === true) {
      if (api) {
        cur.api = api;
        cur.apiText = textBlocks(msg);
      }
      return;
    }
    if (msg.stop_reason === "refusal") cur.api = "refusal";
    if (Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (!isObj(b)) continue;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) cur.text.push(b.text);
        else if (b.type === "tool_use" || b.type === "server_tool_use") cur.tools = true;
      }
    }
    if (typeof msg.stop_reason === "string") cur.stop = msg.stop_reason;
  }
}
