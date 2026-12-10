import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DaemonEvent, DesiredToggles, DoctorCheck, SendResultWire } from "../../src/deepseek/protocol.js";
import { tmpDir } from "../helpers.js";
import { startHarness, type Harness } from "./harness.js";

const ON: DesiredToggles = { think: true, search: true, thinkDirty: false, searchDirty: false };

describe("DeepSeek head against the mock page", () => {
  let h: Harness;
  let chatUrl: string | null = null;

  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it("doctor passes every page check without sending a message", async () => {
    const checks = await h.client.request<DoctorCheck[]>({ op: "doctor", chatUrl: null });
    expect(checks.map((c) => [c.name, c.ok])).toEqual([
      ["Chrome", true],
      ["DeepSeek session", true],
      ["Selectors", true],
      ["Toggle: DeepThink", true],
      ["Toggle: Search", true],
      ["Stream capture", true],
    ]);
    expect(h.mock.requests).toHaveLength(0);
  });

  it("sends a message, streams the reply and applies the default toggles", async () => {
    const events: DaemonEvent[] = [];
    const res = await h.client.request<SendResultWire>({ op: "send", text: "hello there", chatUrl, toggles: ON }, (e) => events.push(e));
    chatUrl = res.chatUrl;
    expect(res.source).toBe("stream");
    expect(res.answer).toBe("Echo: hello there [searched]");
    expect(res.reasoning).toBe("Let me think about this.");
    expect(res.toggles).toEqual({ think: true, search: true });
    expect(h.mock.requests[0]).toMatchObject({ prompt: "hello there", thinking_enabled: true, search_enabled: true });
    const deltas = events.filter((e) => e.type === "delta");
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    const streamed = deltas.map((e) => (e.type === "delta" ? e.delta.answer : "")).join("");
    expect(streamed).toBe(res.answer);
    expect(res.chatUrl).toMatch(/\/a\/chat\/s\/mock-1$/);
  });

  it("keeps one chat thread across messages", async () => {
    const res = await h.client.request<SendResultWire>({ op: "send", text: "line one\nsecond question", chatUrl, toggles: ON });
    expect(res.answer).toBe("Echo: second question [searched]");
    expect(h.mock.requests[1]?.chat_session_id).toBe("mock-1");
    expect(h.mock.requests[1]?.prompt).toBe("line one\nsecond question");
  });

  it("adopts a toggle the user flipped in the browser", async () => {
    const page = await h.userPage();
    await page.click("#search");
    const res = await h.client.request<SendResultWire>({ op: "send", text: "no search please", chatUrl, toggles: ON });
    expect(res.adopted).toEqual({ search: false });
    expect(h.mock.requests.at(-1)?.search_enabled).toBe(false);
    expect(res.answer).toBe("Echo: no search please");
  });

  it("applies a toggle changed from the terminal", async () => {
    const res = await h.client.request<SendResultWire>({
      op: "send",
      text: "think off",
      chatUrl,
      toggles: { think: false, search: false, thinkDirty: true, searchDirty: false },
    });
    expect(res.toggles).toEqual({ think: false, search: false });
    expect(h.mock.requests.at(-1)).toMatchObject({ thinking_enabled: false, search_enabled: false });
    expect(res.reasoning).toBe("");
  });

  it("attaches a file through the upload control", async () => {
    const file = path.join(tmpDir(), "sync.md");
    fs.writeFileSync(file, "# Our conversation\n\nMe: hi\n\nYou: hello");
    const res = await h.client.request<SendResultWire>({ op: "send", text: "see attached", files: [file], chatUrl, toggles: ON });
    expect(h.mock.uploads.at(-1)).toEqual({ name: "sync.md", body: "# Our conversation\n\nMe: hi\n\nYou: hello" });
    expect(h.mock.requests.at(-1)?.ref_file_ids).toHaveLength(1);
    expect(res.answer).toContain("[files: 1]");
  });

  it("pauses on a challenge, brings the window forward and waits for the user", async () => {
    const page = await h.userPage();
    await page.evaluate(() => (window as unknown as { __showChallenge: () => void }).__showChallenge());
    const events: DaemonEvent[] = [];
    const sending = h.client.request<SendResultWire>({ op: "send", text: "after the check", chatUrl, toggles: ON }, (e) => {
      events.push(e);
      if (e.type === "blocked") void page.click("#solve");
    });
    const res = await sending;
    expect(events.some((e) => e.type === "blocked" && /check/.test(e.reason))).toBe(true);
    expect(res.answer).toBe("Echo: after the check [searched]");
  });

  it("serializes concurrent sends: one message at a time", async () => {
    const before = h.mock.requests.length;
    const [a, b] = await Promise.all([
      h.client.request<SendResultWire>({ op: "send", text: "first", chatUrl, toggles: ON }),
      h.client.request<SendResultWire>({ op: "send", text: "second", chatUrl, toggles: ON }),
    ]);
    expect(a.answer).toContain("first");
    expect(b.answer).toContain("second");
    expect(h.mock.requests.slice(before).map((r) => r.prompt)).toEqual(["first", "second"]);
  });

  it("restarts Chrome after a crash and reopens the saved chat", async () => {
    const proc = (h.daemon as unknown as { chrome: { process: { kill: (s: string) => void } | null } }).chrome.process;
    expect(proc).not.toBeNull();
    proc?.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 1000));
    const res = await h.client.request<SendResultWire>({ op: "send", text: "still there?", chatUrl, toggles: ON });
    expect(res.answer).toBe("Echo: still there? [searched]");
    expect(h.mock.requests.at(-1)?.chat_session_id).toBe("mock-1");
  });
});

describe("DeepSeek head fallbacks", () => {
  it("reads the reply from the page when the stream is unparseable", async () => {
    const h = await startHarness({ format: "garbage" });
    try {
      const res = await h.client.request<SendResultWire>({ op: "send", text: "fallback please", chatUrl: null, toggles: ON });
      expect(res.source).toBe("page");
      expect(res.answer).toBe("Echo: fallback please [searched]");
      expect(res.reasoning).toBe("");
    } finally {
      await h.close();
    }
  });

  it("parses the older stream format", async () => {
    const h = await startHarness({ format: "legacy" });
    try {
      const res = await h.client.request<SendResultWire>({ op: "send", text: "legacy please", chatUrl: null, toggles: ON });
      expect(res.source).toBe("stream");
      expect(res.answer).toBe("Echo: legacy please [searched]");
      expect(res.reasoning).toBe("Let me think about this.");
    } finally {
      await h.close();
    }
  });

  it("waits for sign-in during login and reports a signed-out doctor check", async () => {
    const h = await startHarness({ signedIn: false });
    try {
      const checks = await h.client.request<DoctorCheck[]>({ op: "doctor", chatUrl: null });
      expect(checks.at(-1)).toMatchObject({ name: "DeepSeek session", ok: false, configKey: "deepseek.selectors.signed_out" });
      const events: DaemonEvent[] = [];
      const login = h.client.request<{ signedIn: boolean }>({ op: "login" }, (e) => {
        events.push(e);
        if (e.type === "blocked") {
          void (async () => {
            const { chromium } = await import("playwright-core");
            const port = fs.readFileSync(path.join(h.profileDir, "DevToolsActivePort"), "utf8").split("\n")[0];
            const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
            const p = b.contexts()[0]?.pages().find((x) => x.url().includes("sign_in"));
            await p?.fill('input[type="password"]', "pw");
            await p?.click("text=Log in");
            await b.close();
          })();
        }
      });
      expect(await login).toMatchObject({ signedIn: true });
      expect(events.some((e) => e.type === "blocked" && /signed out/.test(e.reason))).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("enforces the minimum gap between sends", async () => {
    const h = await startHarness({}, { deepseek: { min_send_gap_s: 2 } });
    try {
      await h.client.request<SendResultWire>({ op: "send", text: "one", chatUrl: null, toggles: ON });
      const t0 = Date.now();
      const events: DaemonEvent[] = [];
      await h.client.request<SendResultWire>({ op: "send", text: "two", chatUrl: null, toggles: ON }, (e) => events.push(e));
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1500);
      expect(events.some((e) => e.type === "info" && /min_send_gap_s/.test(e.message))).toBe(true);
    } finally {
      await h.close();
    }
  });
});
