import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Locator, Page } from "playwright-core";
import type { Config } from "../core/config.js";
import { BerundaError, errorMessage } from "../core/errors.js";
import { EMIT_BINDING, injectedScript, type PageStreamEvent } from "./inject.js";
import { find, tryFind } from "./selectors.js";
import { DeepSeekStreamParser, type StreamDelta } from "./stream-parser.js";

export type ToggleName = "think" | "search";

export interface Toggles {
  think: boolean;
  search: boolean;
}

export interface PageStatus {
  url: string;
  signedIn: boolean;
  challenge: boolean;
}

export interface SendOptions {
  onDelta?: (d: StreamDelta) => void;
  /** Called when a challenge or sign-in wall appears and we are waiting for the user. */
  onBlocked?: (reason: string) => void;
  /** Files to attach before sending. */
  files?: string[];
}

export interface SendResult {
  answer: string;
  reasoning: string;
  source: "stream" | "page";
  chatUrl: string;
  /** Raw stream text, kept only for format debugging (never logged to the transcript). */
  rawStreamBytes: number;
}

interface StreamWaiter {
  started: (ev: PageStreamEvent) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const BINDINGS = new WeakMap<BrowserContext, { target: DeepSeekDriver }>();

/**
 * Drives the real chat.deepseek.com page. Everything here is what a person
 * would do: read the page, click toggles, paste text, press Send, attach a
 * file. The page's own code makes every request to DeepSeek.
 */
export class DeepSeekDriver {
  private page: Page | null = null;
  private readonly streams = new Map<string, { parser: DeepSeekStreamParser; raw: number; ended: boolean; error?: string; onDelta?: (d: StreamDelta) => void }>();
  private waiter: StreamWaiter | null = null;

  /** True once Send was clicked for the current message: from then on it must never be retried. */
  clicked = false;

  constructor(
    private readonly context: BrowserContext,
    private cfg: Config,
  ) {}

  setConfig(cfg: Config): void {
    this.cfg = cfg;
  }

  async init(): Promise<void> {
    // A binding can be registered once per browser context; a new driver on the
    // same context (after the tab was closed) takes over the existing one.
    const registered = BINDINGS.get(this.context);
    if (registered) {
      registered.target = this;
    } else {
      const slot = { target: this as DeepSeekDriver };
      BINDINGS.set(this.context, slot);
      await this.context.exposeBinding(EMIT_BINDING, (_src, ev: PageStreamEvent) => {
        slot.target.onStreamEvent(ev);
      });
      await this.context.addInitScript(injectedScript(this.cfg.deepseek.stream_url_pattern));
    }
    const script = injectedScript(this.cfg.deepseek.stream_url_pattern);
    const existing = this.context.pages().find((p) => p.url().startsWith(this.origin()));
    this.page = existing ?? this.context.pages()[0] ?? (await this.context.newPage());
    if (existing) await existing.evaluate(script).catch(() => undefined);
  }

  private origin(): string {
    return new URL(this.cfg.deepseek.url).origin;
  }

  get current(): Page {
    if (!this.page || this.page.isClosed()) {
      throw new BerundaError("chrome", "The DeepSeek tab was closed", "chrome.profile_dir", "BERUNDA reopens it on the next message.");
    }
    return this.page;
  }

  isAlive(): boolean {
    return this.page !== null && !this.page.isClosed();
  }

  /** Open the saved chat thread, or DeepSeek's start page for a new one. */
  async open(chatUrl: string | null): Promise<void> {
    if (!this.page || this.page.isClosed()) this.page = await this.context.newPage();
    const target = chatUrl ?? this.cfg.deepseek.url;
    const here = this.page.url();
    if (here !== target && !(chatUrl === null && here.startsWith(this.origin()) && !/\/chat\/s\//.test(here))) {
      await this.page.goto(target, { waitUntil: "domcontentloaded", timeout: 60000 });
    }
    await this.settle();
  }

  async newChat(): Promise<void> {
    await this.current.goto(this.cfg.deepseek.url, { waitUntil: "domcontentloaded", timeout: 60000 });
    await this.settle();
  }

  /**
   * Wait for the page to finish loading: signed in with the message box
   * showing, or clearly on the sign-in page, or showing a challenge.
   */
  private async settle(timeoutMs = 20000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const s = await this.status().catch(() => null);
      if (s && (s.challenge || s.signedIn || /sign_in|login/i.test(new URL(s.url).pathname))) return;
      await sleep(300);
    }
  }

  /** Status after giving a freshly loaded page a moment to settle. */
  async settledStatus(): Promise<PageStatus> {
    await this.settle(10000);
    return this.status();
  }

  url(): string {
    return this.page && !this.page.isClosed() ? this.page.url() : "";
  }

  async status(): Promise<PageStatus> {
    const page = this.current;
    const sel = this.cfg.deepseek.selectors;
    const challenge = (await tryFind(page, sel, "challenge")) !== null;
    const url = page.url();
    const onSignIn = /sign_in|sign_up|login|signin/i.test(new URL(url).pathname);
    if (onSignIn) return { url, challenge, signedIn: false };
    const signedOutMarker = (await tryFind(page, sel, "signed_out")) !== null;
    const hasInput = (await tryFind(page, sel, "input")) !== null;
    // Signed in means positive evidence: the chat box is there and no sign-in form is.
    return { url, challenge, signedIn: hasInput && !signedOutMarker };
  }

  /** Bring the Chrome window to the front, un-minimizing it if needed. */
  async show(): Promise<void> {
    const page = this.current;
    try {
      const cdp = await this.context.newCDPSession(page);
      const { windowId } = (await cdp.send("Browser.getWindowForTarget")) as { windowId: number };
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
      await cdp.detach();
    } catch {
      // Not fatal: headless or an older Chrome.
    }
    await page.bringToFront();
  }

  /**
   * If a challenge or the sign-in page is showing, bring the window forward and
   * wait for the user to deal with it. Never solves anything automatically.
   */
  async waitUntilClear(onBlocked?: (reason: string) => void, timeoutMs = 15 * 60_000): Promise<void> {
    let announced = "";
    let signedOutSince = 0;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!this.isAlive()) {
        // The user closed the tab: open it again and keep waiting.
        this.page = await this.context.newPage();
        await this.page.goto(this.cfg.deepseek.url, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => undefined);
        announced = "";
      }
      const s = await this.status().catch(() => null);
      if (!s) {
        await sleep(1000);
        continue;
      }
      if (!s.challenge && s.signedIn) {
        // The page can still redirect right after loading: confirm once more.
        await sleep(1200);
        const again = await this.status().catch(() => null);
        if (again && again.signedIn && !again.challenge) return;
        continue;
      }
      // While the page is still loading it can look signed out for a moment:
      // only announce it once it lasts, or the sign-in page is showing.
      if (!s.challenge && !s.signedIn && signedOutSince === 0) signedOutSince = Date.now();
      const settledOut = /sign_in|login/i.test(new URL(s.url).pathname) || (signedOutSince > 0 && Date.now() - signedOutSince > 4000);
      const reason = s.challenge
        ? "DeepSeek is showing a check (CAPTCHA or unusual-activity notice). Solve it in the Chrome window; BERUNDA is waiting."
        : settledOut
          ? "DeepSeek is signed out. Sign in in the Chrome window; BERUNDA is waiting."
          : "";
      if (!reason) {
        await sleep(500);
        continue;
      }
      if (reason !== announced) {
        announced = reason;
        await this.show();
        onBlocked?.(reason);
      }
      if (Date.now() > deadline) {
        throw new BerundaError(
          "deepseek-session",
          s.challenge ? "Timed out waiting for the DeepSeek check to be solved" : "Timed out waiting for DeepSeek sign-in",
          s.challenge ? "deepseek.selectors.challenge" : "deepseek.selectors.signed_out",
          "Run `berunda login` and sign in, then try again.",
        );
      }
      await sleep(1500);
    }
  }

  private async toggleLocator(name: ToggleName): Promise<Locator> {
    return find(this.current, this.cfg.deepseek.selectors, name === "think" ? "think_toggle" : "search_toggle");
  }

  async readToggle(name: ToggleName): Promise<boolean> {
    const loc = await this.toggleLocator(name);
    const pattern = this.cfg.deepseek.toggle_on_pattern;
    const state = await loc.evaluate((el, pat) => {
      const re = new RegExp(pat, "i");
      const attrs = ["aria-pressed", "aria-checked", "aria-selected", "data-state", "data-checked"];
      let node: Element | null = el;
      for (let depth = 0; node && depth < 2; depth++, node = node.parentElement) {
        for (const a of attrs) {
          const v = node.getAttribute(a);
          if (v === "true" || v === "on" || v === "checked" || v === "active") return true;
          if (v === "false" || v === "off" || v === "unchecked" || v === "inactive") return false;
        }
        const input = node.querySelector('input[type="checkbox"]');
        if (input instanceof HTMLInputElement) return input.checked;
        const cls = node.getAttribute("class") ?? "";
        if (re.test(cls)) return true;
      }
      return false;
    }, pattern);
    return state;
  }

  async readToggles(): Promise<Toggles> {
    return { think: await this.readToggle("think"), search: await this.readToggle("search") };
  }

  async setToggle(name: ToggleName, on: boolean): Promise<void> {
    if ((await this.readToggle(name)) === on) return;
    const loc = await this.toggleLocator(name);
    await loc.click();
    for (let i = 0; i < 20; i++) {
      if ((await this.readToggle(name)) === on) return;
      await sleep(100);
    }
    throw new BerundaError(
      "deepseek-toggles",
      `Clicked the ${name === "think" ? "DeepThink" : "Search"} toggle but its state did not change`,
      name === "think" ? "deepseek.selectors.think_toggle" : "deepseek.selectors.search_toggle",
      "If the toggle uses a different 'on' marker, adjust deepseek.toggle_on_pattern.",
    );
  }

  onStreamEvent(ev: PageStreamEvent): void {
    if (ev.kind === "start") {
      const entry = { parser: new DeepSeekStreamParser(), raw: 0, ended: false };
      this.streams.set(ev.id, entry);
      if (!ev.id.startsWith("probe")) this.waiter?.started(ev);
      return;
    }
    const s = this.streams.get(ev.id);
    if (!s) return;
    if (ev.kind === "chunk" && ev.text) {
      s.raw += ev.text.length;
      // Off by default. Writes raw reply streams for format debugging only.
      const debugDir = process.env.BERUNDA_DEBUG_STREAM_DIR;
      if (debugDir) fs.appendFileSync(path.join(debugDir, `stream-${ev.id}.sse`), ev.text);
      const d = s.parser.push(ev.text);
      if (d.answer || d.reasoning) s.onDelta?.(d);
    } else if (ev.kind === "end") {
      const d = s.parser.end();
      if (d.answer || d.reasoning) s.onDelta?.(d);
      s.ended = true;
      if (ev.error) s.error = ev.error;
    }
  }

  /** Doctor check: push a synthetic chunk through the injected script. Sends nothing. */
  async probeStream(): Promise<boolean> {
    const page = this.current;
    const sample = 'data: {"v":{"response":{"fragments":[{"type":"RESPONSE","content":"berunda-probe"}]}}}\n\n';
    const before = new Set(this.streams.keys());
    const installed = await page.evaluate(() => typeof (window as unknown as { __berundaProbe?: unknown }).__berundaProbe === "function");
    if (!installed) return false;
    await page.evaluate((t) => (window as unknown as { __berundaProbe: (s: string) => Promise<void> }).__berundaProbe(t), sample);
    for (let i = 0; i < 20; i++) {
      for (const [id, s] of this.streams) {
        if (!before.has(id) && id.startsWith("probe") && s.ended) {
          this.streams.delete(id);
          return s.parser.snapshot().answer === "berunda-probe";
        }
      }
      await sleep(50);
    }
    return false;
  }

  private async sendEnabled(send: Locator): Promise<boolean> {
    return send.evaluate((el) => {
      if (el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled")) return false;
      return !/disabled/i.test(el.getAttribute("class") ?? "");
    });
  }

  async attach(files: string[]): Promise<void> {
    const page = this.current;
    const sel = this.cfg.deepseek.selectors;
    const input = await find(page, sel, "upload", { visible: false });
    await input.setInputFiles(files);
    // Wait until the page has finished uploading and Send becomes available.
    const deadline = Date.now() + 120_000;
    await sleep(500);
    while (Date.now() < deadline) {
      const busy = await page
        .locator("text=/uploading|parsing|上传中|解析中/i")
        .count()
        .catch(() => 0);
      if (busy === 0) return;
      await sleep(500);
    }
    throw new BerundaError("deepseek-selectors", "The file upload did not finish within two minutes", "deepseek.selectors.upload");
  }

  private async replyCount(): Promise<number> {
    const alts = this.cfg.deepseek.selectors.reply.split("||").map((s) => s.trim());
    for (const a of alts) {
      const n = await this.current.locator(a).count().catch(() => 0);
      if (n > 0) return n;
    }
    return 0;
  }

  private async lastReplyText(): Promise<string> {
    const alts = this.cfg.deepseek.selectors.reply.split("||").map((s) => s.trim());
    for (const a of alts) {
      const loc = this.current.locator(a);
      if ((await loc.count().catch(() => 0)) > 0) return (await loc.last().innerText()).trim();
    }
    return "";
  }

  /**
   * Paste the text into the message box and press Send, then stream the reply.
   * Falls back to reading the finished reply from the page if the stream
   * can't be understood.
   */
  async send(text: string, opts: SendOptions = {}): Promise<SendResult> {
    this.clicked = false;
    await this.waitUntilClear(opts.onBlocked);
    const page = this.current;
    const sel = this.cfg.deepseek.selectors;
    if (opts.files?.length) await this.attach(opts.files);
    const input = await find(page, sel, "input");
    await input.click();
    await input.fill("");
    // insertText behaves like a paste: one input event with the whole text.
    await page.keyboard.insertText(text);
    const send = await find(page, sel, "send");
    for (let i = 0; i < 50 && !(await this.sendEnabled(send)); i++) await sleep(100);
    if (!(await this.sendEnabled(send))) {
      throw new BerundaError("deepseek-selectors", "The Send button stayed disabled after the message was entered", "deepseek.selectors.send");
    }
    const repliesBefore = await this.replyCount();
    const started = new Promise<PageStreamEvent | null>((resolve) => {
      this.waiter = { started: (ev) => resolve(ev) };
      setTimeout(() => resolve(null), 30_000);
    });
    this.clicked = true;
    await send.click();
    const deadline = Date.now() + this.cfg.deepseek.reply_timeout_s * 1000;
    let ev: PageStreamEvent | null | undefined;
    // Wait for the stream to start, pausing for any check that appears.
    for (;;) {
      ev = await Promise.race([started, sleep(1500).then(() => undefined)]);
      if (ev !== undefined) break;
      const s = await this.status();
      if (s.challenge || !s.signedIn) await this.waitUntilClear(opts.onBlocked);
    }
    this.waiter = null;
    let answer = "";
    let reasoning = "";
    let source: "stream" | "page" = "page";
    let raw = 0;
    if (ev) {
      const entry = this.streams.get(ev.id);
      if (entry) {
        if (opts.onDelta) entry.onDelta = opts.onDelta;
        // Replay anything that arrived before onDelta was attached.
        const snap = entry.parser.snapshot();
        if (opts.onDelta && (snap.answer || snap.reasoning)) opts.onDelta({ answer: snap.answer, reasoning: snap.reasoning });
        while (!entry.ended) {
          if (Date.now() > deadline) {
            throw new BerundaError("deepseek-stream", "DeepSeek's reply did not finish in time", "deepseek.reply_timeout_s");
          }
          const s = await this.status().catch(() => null);
          if (s && (s.challenge || !s.signedIn)) await this.waitUntilClear(opts.onBlocked);
          await sleep(250);
        }
        raw = entry.raw;
        const final = entry.parser.snapshot();
        this.streams.delete(ev.id);
        if (entry.parser.understood()) {
          answer = final.answer;
          reasoning = final.reasoning;
          source = "stream";
        }
        if (entry.error && !answer) {
          throw new BerundaError("deepseek-stream", `The reply stream broke: ${entry.error}`, "deepseek.stream_url_pattern");
        }
      }
    }
    if (source === "page") {
      answer = await this.waitForPageReply(repliesBefore, deadline);
    }
    if (!answer.trim()) {
      throw new BerundaError(
        "deepseek-stream",
        "DeepSeek's reply was empty or could not be read from the stream or the page",
        "deepseek.selectors.reply",
      );
    }
    return { answer: answer.trim(), reasoning: reasoning.trim(), source, chatUrl: page.url(), rawStreamBytes: raw };
  }

  private async waitForPageReply(before: number, deadline: number): Promise<string> {
    let last = "";
    let stableSince = Date.now();
    while (Date.now() < deadline) {
      const n = await this.replyCount();
      if (n > before) {
        const t = await this.lastReplyText().catch((err: unknown) => {
          throw new BerundaError("deepseek-stream", `Cannot read the reply from the page: ${errorMessage(err)}`, "deepseek.selectors.reply");
        });
        if (t !== last) {
          last = t;
          stableSince = Date.now();
        } else if (t && Date.now() - stableSince > 3000) {
          return t;
        }
      }
      await sleep(400);
    }
    throw new BerundaError("deepseek-stream", "DeepSeek's reply did not finish in time", "deepseek.reply_timeout_s");
  }
}
