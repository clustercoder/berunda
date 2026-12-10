import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { DEFAULT_CONFIG, type Config } from "../core/config.js";
import { BerundaError, errorMessage } from "../core/errors.js";
import { currentPlatform } from "../core/paths.js";
import { VERSION, buildId } from "../version.js";
import { findChrome, launchChrome, resolveProfileDir, type LaunchedChrome } from "./chrome.js";
import { DeepSeekDriver, type ToggleName, type Toggles } from "./page.js";
import type { DaemonConfig, DaemonEvent, DoctorCheck, Envelope, PingResult, Reply, Request, SendResultWire, StatusResult, WireError } from "./protocol.js";
import { LineReader } from "./protocol.js";
import { RateGuard } from "./rate.js";
import { SELECTOR_LABELS, tryFind, type SelectorKey } from "./selectors.js";

export interface DaemonInfo {
  pid: number;
  socket: string;
  token: string;
  version: string;
  build: string;
}

export interface DaemonOptions {
  socketPath: string;
  dataDir: string;
  /** Write the token/info file (false in tests that run the daemon in-process). */
  writeInfo?: boolean;
  log?: (line: string) => void;
  /** Called once the daemon has fully stopped. */
  onStopped?: () => void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function infoFile(dataDir: string): string {
  return path.join(dataDir, "daemon.json");
}

function toWire(err: unknown): WireError {
  if (err instanceof BerundaError) {
    return { component: err.component, message: err.message, configKey: err.configKey, ...(err.hint ? { hint: err.hint } : {}) };
  }
  return { component: "daemon", message: errorMessage(err), configKey: "(see daemon.log in the BERUNDA data folder)" };
}

/**
 * The daemon owns Chrome and the DeepSeek page and keeps them warm between
 * messages. It handles one request that touches the page at a time.
 */
export class Daemon {
  readonly token = crypto.randomBytes(24).toString("hex");
  private server: net.Server | null = null;
  private browser: Browser | null = null;
  private chrome: LaunchedChrome | null = null;
  private driver: DeepSeekDriver | null = null;
  private cfg: Config = DEFAULT_CONFIG;
  private chatUrl: string | null = null;
  private readonly rate: RateGuard;
  private queue: Promise<unknown> = Promise.resolve();
  private stopping = false;
  /** Toggle states BERUNDA last saw or set on the page. */
  private lastApplied: Partial<Toggles> = {};
  private readonly log: (line: string) => void;

  constructor(private readonly opts: DaemonOptions) {
    this.rate = new RateGuard(path.join(opts.dataDir, "daily.json"));
    this.log = opts.log ?? (() => undefined);
  }

  async listen(): Promise<DaemonInfo> {
    const sock = this.opts.socketPath;
    if (currentPlatform() !== "win32") {
      fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(path.dirname(sock), 0o700);
      } catch {
        // XDG_RUNTIME_DIR is already private
      }
      fs.rmSync(sock, { force: true });
    }
    const server = net.createServer((c) => this.onConnection(c));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sock, () => resolve());
    });
    if (currentPlatform() !== "win32") fs.chmodSync(sock, 0o600);
    this.server = server;
    const info: DaemonInfo = { pid: process.pid, socket: sock, token: this.token, version: VERSION, build: buildId() };
    if (this.opts.writeInfo !== false) {
      fs.mkdirSync(this.opts.dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(infoFile(this.opts.dataDir), JSON.stringify(info), { mode: 0o600 });
    }
    this.log(`listening on ${sock}`);
    return info;
  }

  private onConnection(c: net.Socket): void {
    const reader = new LineReader((line) => {
      let env: Envelope;
      try {
        env = JSON.parse(line) as Envelope;
      } catch {
        c.destroy();
        return;
      }
      if (env.token !== this.token) {
        c.destroy();
        return;
      }
      const send = (r: Reply): void => {
        if (!c.destroyed) c.write(JSON.stringify(r) + "\n");
      };
      const emit = (event: DaemonEvent): void => send({ id: env.id, type: "event", event });
      this.cfg = mergeDaemonConfig(env.config);
      this.driver?.setConfig(this.cfg);
      // ping/stop answer immediately; everything that touches the page is serialized.
      const run = env.req.op === "ping" || env.req.op === "stop" ? this.handle(env.req, emit) : this.serial(() => this.handle(env.req, emit));
      run.then(
        (result) => send({ id: env.id, type: "result", result: result ?? null }),
        (err: unknown) => {
          this.log(`error in ${env.req.op}: ${errorMessage(err)}`);
          send({ id: env.id, type: "error", error: toWire(err) });
        },
      );
    });
    c.on("data", (d) => reader.push(d));
    c.on("error", () => undefined);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Start or reattach Chrome, and reopen the saved chat after a crash. */
  private async ensureDriver(): Promise<DeepSeekDriver> {
    if (this.driver && this.browser?.isConnected() && this.driver.isAlive()) return this.driver;
    if (!this.browser?.isConnected()) {
      this.driver = null;
      this.lastApplied = {};
      const executable = findChrome(this.cfg.chrome.path);
      const profileDir = resolveProfileDir(this.cfg.chrome.profile_dir);
      this.chrome = await launchChrome({
        executable,
        profileDir,
        url: this.chatUrl ?? this.cfg.deepseek.url,
        headless: this.cfg.chrome.headless || process.env.BERUNDA_TEST_HEADLESS === "1",
      });
      try {
        this.browser = await chromium.connectOverCDP(this.chrome.endpoint, { timeout: 30000 });
      } catch (err) {
        throw new BerundaError("chrome", `Cannot attach to Chrome's debugging port: ${errorMessage(err)}`, "chrome.path");
      }
      this.browser.on("disconnected", () => {
        this.log("chrome disconnected");
        this.browser = null;
        this.driver = null;
      });
      this.log(`chrome ${this.chrome.reused ? "reused" : "started"} on port ${this.chrome.port}`);
    }
    const context = this.browser?.contexts()[0];
    if (!context) throw new BerundaError("chrome", "Chrome has no browser window to use", "chrome.profile_dir");
    const driver = new DeepSeekDriver(context, this.cfg);
    await driver.init();
    await driver.open(this.chatUrl);
    this.driver = driver;
    return driver;
  }

  private async handle(req: Request, emit: (e: DaemonEvent) => void): Promise<unknown> {
    switch (req.op) {
      case "ping": {
        const r: PingResult = { pid: process.pid, version: VERSION, chrome: Boolean(this.browser?.isConnected()), url: this.driver?.url() ?? "" };
        return r;
      }
      case "stop":
        setTimeout(() => void this.stop(), 50);
        return { stopping: true };
      case "open": {
        this.chatUrl = req.chatUrl;
        const d = await this.ensureDriver();
        await d.open(req.chatUrl);
        return { url: d.url() };
      }
      case "status": {
        const d = await this.ensureDriver();
        const s = await d.status();
        let toggles: Toggles | null = null;
        if (s.signedIn && !s.challenge) toggles = await d.readToggles().catch(() => null);
        const r: StatusResult = { ...s, toggles };
        return r;
      }
      case "toggles":
        return (await this.ensureDriver()).readToggles();
      case "show": {
        const d = await this.ensureDriver();
        await d.show();
        return { url: d.url() };
      }
      case "newChat": {
        this.chatUrl = null;
        const d = await this.ensureDriver();
        await d.newChat();
        return { url: d.url() };
      }
      case "login":
        return this.login(emit);
      case "send":
        return this.send(req, emit);
      case "doctor":
        if (req.chatUrl !== null) this.chatUrl = req.chatUrl;
        return this.doctor();
    }
  }

  private async login(emit: (e: DaemonEvent) => void): Promise<{ signedIn: boolean; url: string }> {
    // If the user closes the window while signing in, start it again (a few times at most).
    for (let attempt = 1; ; attempt++) {
      try {
        const d = await this.ensureDriver();
        await d.show();
        await d.waitUntilClear((reason) => emit({ type: "blocked", reason }), 30 * 60_000);
        return { signedIn: true, url: d.url() };
      } catch (err) {
        if (attempt >= 3 || this.browser?.isConnected()) throw err;
        emit({ type: "info", message: "The Chrome window was closed; opening it again." });
        await sleep(1000);
      }
    }
  }

  private async send(req: Extract<Request, { op: "send" }>, emit: (e: DaemonEvent) => void): Promise<SendResultWire> {
    if (this.rate.isBusy()) {
      throw new BerundaError("deepseek-rate", "A DeepSeek message is already in progress; BERUNDA sends one at a time", "deepseek.min_send_gap_s");
    }
    this.rate.begin();
    let sent = false;
    try {
      const wait = this.rate.waitMs(this.cfg.deepseek.min_send_gap_s);
      if (wait > 0) {
        emit({ type: "info", message: `waiting ${Math.ceil(wait / 1000)}s (deepseek.min_send_gap_s)` });
        await sleep(wait);
      }
      this.chatUrl = req.chatUrl;
      let attempt = 0;
      for (;;) {
        attempt++;
        const d = await this.ensureDriver();
        try {
          await d.open(req.chatUrl);
          await d.waitUntilClear((reason) => emit({ type: "blocked", reason }));
          const adopted = await this.syncToggles(d, req.toggles);
          const res = await d.send(req.text, {
            onDelta: (delta) => emit({ type: "delta", delta }),
            onBlocked: (reason) => emit({ type: "blocked", reason }),
            ...(req.files?.length ? { files: req.files } : {}),
          });
          sent = true;
          this.chatUrl = res.chatUrl;
          const count = this.rate.count();
          const limit = this.cfg.deepseek.daily_soft_limit;
          const toggles = await d.readToggles().catch(() => ({ think: req.toggles.think, search: req.toggles.search }));
          return {
            answer: res.answer,
            reasoning: res.reasoning,
            source: res.source,
            chatUrl: res.chatUrl,
            toggles,
            adopted,
            dailyCount: count,
            ...(count >= limit ? { warning: `${count} DeepSeek messages today, over the soft limit of ${limit} (deepseek.daily_soft_limit)` } : {}),
          };
        } catch (err) {
          if (d.clicked) sent = true;
          // At most one retry after a wait, and never once Send was clicked.
          if (d.clicked || attempt >= 2 || (err instanceof BerundaError && err.component === "config")) throw err;
          const waitS = this.cfg.deepseek.retry_wait_s;
          emit({ type: "info", message: `${errorMessage(err)} — retrying once in ${waitS}s` });
          await sleep(waitS * 1000);
        }
      }
    } finally {
      this.rate.finish(sent);
    }
  }

  /**
   * Make the page's toggles match the desired state. A toggle the user clicked
   * in the browser since our last send is adopted as the new desired state;
   * otherwise (or if it was also changed from the terminal) the page is set to
   * the desired state.
   */
  private async syncToggles(d: DeepSeekDriver, want: Extract<Request, { op: "send" }>["toggles"]): Promise<Partial<Toggles>> {
    const adopted: Partial<Toggles> = {};
    const names: ToggleName[] = ["think", "search"];
    for (const name of names) {
      const real = await d.readToggle(name);
      const dirty = name === "think" ? want.thinkDirty : want.searchDirty;
      const known = this.lastApplied[name];
      if (!dirty && known !== undefined && real !== known) {
        adopted[name] = real;
        this.lastApplied[name] = real;
        continue;
      }
      if (real !== want[name]) await d.setToggle(name, want[name]);
      this.lastApplied[name] = want[name];
    }
    return adopted;
  }

  private async doctor(): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    let d: DeepSeekDriver;
    try {
      d = await this.ensureDriver();
      checks.push({ name: "Chrome", ok: true, detail: `${this.chrome?.reused ? "reused" : "started"} with the BERUNDA profile, CDP on 127.0.0.1:${this.chrome?.port ?? "?"}` });
    } catch (err) {
      const w = toWire(err);
      checks.push({ name: "Chrome", ok: false, detail: w.message, configKey: w.configKey });
      return checks;
    }
    const s = await d.settledStatus();
    if (!s.signedIn || s.challenge) {
      checks.push({
        name: "DeepSeek session",
        ok: false,
        detail: s.challenge ? "a challenge is showing; solve it in the Chrome window" : "not signed in; run `berunda login`",
        configKey: s.challenge ? "deepseek.selectors.challenge" : "deepseek.selectors.signed_out",
      });
      return checks;
    }
    checks.push({ name: "DeepSeek session", ok: true, detail: `signed in at ${new URL(s.url).host}, no challenge showing` });
    const keys: SelectorKey[] = ["input", "send", "think_toggle", "search_toggle", "upload"];
    const missing: string[] = [];
    for (const k of keys) {
      const page = d.current;
      const found = await tryFind(page, this.cfg.deepseek.selectors, k, { visible: k !== "upload" });
      if (!found) missing.push(k);
    }
    if (missing.length) {
      checks.push({
        name: "Selectors",
        ok: false,
        detail: `not found: ${missing.map((k) => SELECTOR_LABELS[k as SelectorKey]).join(", ")}`,
        configKey: `deepseek.selectors.${missing[0] ?? ""}`,
      });
      return checks;
    }
    checks.push({ name: "Selectors", ok: true, detail: "message box, send, both toggles and upload control found" });
    for (const name of ["think", "search"] as const) {
      const key = name === "think" ? "deepseek.selectors.think_toggle" : "deepseek.selectors.search_toggle";
      try {
        const before = await d.readToggle(name);
        await d.setToggle(name, !before);
        await d.setToggle(name, before);
        checks.push({ name: `Toggle: ${name === "think" ? "DeepThink" : "Search"}`, ok: true, detail: `read (${before ? "on" : "off"}), flipped and restored` });
      } catch (err) {
        checks.push({ name: `Toggle: ${name === "think" ? "DeepThink" : "Search"}`, ok: false, detail: errorMessage(err), configKey: key });
        return checks;
      }
    }
    const probe = await d.probeStream().catch(() => false);
    checks.push(
      probe
        ? { name: "Stream capture", ok: true, detail: "a test chunk passed through the injected script (nothing sent)" }
        : { name: "Stream capture", ok: false, detail: "the injected script did not forward the test chunk", configKey: "deepseek.stream_url_pattern" },
    );
    return checks;
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.log("stopping");
    try {
      if (this.browser) {
        const b = this.browser;
        this.browser = null;
        // Close Chrome the way quitting it would, so it saves the profile
        // (DeepSeek keeps its sign-in in the page's storage).
        const cdp = await b.newBrowserCDPSession().catch(() => null);
        await cdp?.send("Browser.close").catch(() => undefined);
        const proc = this.chrome?.process;
        if (proc && proc.exitCode === null) {
          await new Promise<void>((r) => {
            const t = setTimeout(() => {
              proc.kill();
              r();
            }, 10000);
            proc.once("exit", () => {
              clearTimeout(t);
              r();
            });
          });
        }
      }
    } finally {
      await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
      if (this.opts.writeInfo !== false) fs.rmSync(infoFile(this.opts.dataDir), { force: true });
      this.opts.onStopped?.();
    }
  }
}

function mergeDaemonConfig(c: DaemonConfig): Config {
  return { ...DEFAULT_CONFIG, deepseek: c.deepseek, chrome: c.chrome };
}
