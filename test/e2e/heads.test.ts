import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Session } from "../../src/app.js";
import { configWith, type Config } from "../../src/core/config.js";
import { findSessionFile } from "../../src/claude/session.js";
import { ensureProject } from "../../src/core/project.js";
import { startMockOllama, type MockOllama } from "../mock/ollama.js";
import { tmpDir } from "../helpers.js";
import { startHarness, type Harness } from "./harness.js";

const win = process.platform === "win32";
const FAKE_CLAUDE = path.join(import.meta.dirname, "..", "fake-claude", win ? "claude.cmd" : "fake-claude.mjs");
const FAKE_CODEX = path.join(import.meta.dirname, "..", "fake-codex", win ? "codex.cmd" : "fake-codex.mjs");

describe("four heads: DeepSeek → Codex → DeepSeek, Claude → DeepSeek and Codex → Ollama on their own (mock DeepSeek and Ollama, stand-in claude and codex)", () => {
  let h: Harness;
  let ollama: MockOllama;
  let project: string;
  let claudeHome: string;
  let codexHome: string;
  let cfg: Config;
  let session: Session;
  const savedEnv = { ...process.env };
  const cfgOverride = () => ({
    deepseek: { url: h.mock.url, min_send_gap_s: 0, reply_timeout_s: 30 },
    chrome: { profile_dir: h.profileDir, headless: true },
    claude: { binary: FAKE_CLAUDE },
    codex: { binary: FAKE_CODEX },
  });

  beforeAll(async () => {
    h = await startHarness();
    ollama = await startMockOllama();
    project = tmpDir("berunda-heads-");
    // A secret and a normal file in the project: only the second may ever be shared.
    fs.writeFileSync(path.join(project, ".env"), "API_KEY=supersecret-value\n");
    fs.writeFileSync(path.join(project, "notes.md"), "# Notes\nShip on Friday.\n");
    claudeHome = tmpDir("claude-home-");
    codexHome = tmpDir("codex-home-");
    process.env.CLAUDE_CONFIG_DIR = claudeHome;
    process.env.CODEX_HOME = codexHome;
    cfg = configWith({ ...cfgOverride(), ollama: { host: ollama.url } });
    session = new Session(cfg, ensureProject(project), h.client);
  });
  afterAll(async () => {
    process.env = savedEnv;
    await ollama.close();
    await h.close();
  });

  it("chats with DeepSeek first", { timeout: 120000 }, async () => {
    await session.handle("Remember this: the codename is RED KITE.");
    expect(session.transcript.all()).toHaveLength(2);
  });

  it("/codex hands Codex the conversation as its own and imports what it did", async () => {
    fs.writeFileSync(path.join(codexHome, "plan.json"), JSON.stringify({ userSays: "Write the codename to code.txt", write: { file: "code.txt", content: "RED KITE\n" }, after: "Saved it." }));
    process.env.FAKE_CODEX_PLAN = path.join(codexHome, "plan.json");
    await session.handle("/codex");
    delete process.env.FAKE_CODEX_PLAN;
    const recap = fs.readFileSync(path.join(codexHome, "last-prompt.txt"), "utf8");
    expect(recap).toMatch(/^Here is our conversation so far/);
    expect(recap).toContain("Me: Remember this: the codename is RED KITE.");
    expect(recap).toContain("You: Echo: Remember this: the codename is RED KITE. [searched]");
    expect(recap).not.toMatch(/DeepSeek/);
    expect(fs.readFileSync(path.join(project, "code.txt"), "utf8")).toBe("RED KITE\n");
    expect(session.state.codex_session_id).toMatch(/^[0-9a-f-]{36}$/);
    const imported = session.transcript.all().slice(2);
    // The recap prompt is plumbing and is not imported as a user turn.
    expect(imported.map((t) => [t.role, t.head ?? null])).toEqual([
      ["assistant", "codex"],
      ["user", null],
      ["assistant", "codex"],
      ["action", "codex"],
      ["action", "codex"],
      ["assistant", "codex"],
    ]);
    expect(imported[0]?.text).toContain('The first thing you told me was: "Remember this: the codename is RED KITE."');
    expect(imported[3]?.text).toBe("Wrote code.txt → +1 −0");
    expect(imported[4]?.text).toBe("Ran cat code.txt → exit 0");
    expect(imported[4]?.detail_ref).toMatch(/^details\//);
    expect(session.transcript.all().slice(0, 2).every((t) => t.seen_by.includes("codex"))).toBe(true);
    expect(session.state.active_head).toBe("deepseek");
  });

  it("brings Codex's work back to DeepSeek as its own", async () => {
    const before = h.mock.requests.length;
    await session.handle("What did you just save?");
    const prompt = h.mock.requests[before]?.prompt ?? "";
    expect(prompt).toMatch(/^\[Conversation sync/);
    expect(prompt).toContain("Me: Write the codename to code.txt");
    expect(prompt).toContain("→ You wrote `code.txt` (+1 −0)");
    expect(prompt).toContain("→ You ran `cat code.txt` → exit 0");
    expect(prompt).not.toMatch(/Codex/);
    expect(session.plan("deepseek").deltaIds).toEqual([]);
    // The project's files travel with it, without the secret.
    expect(prompt).toContain("The attached project-files.md is the current state of our project folder");
    const upload = h.mock.uploads.at(-1);
    expect(upload?.name).toBe("project-files.md");
    expect(upload?.body).toContain("### code.txt");
    expect(upload?.body).toContain("RED KITE");
    expect(upload?.body).toContain("Ship on Friday.");
    expect(upload?.body).not.toContain("supersecret");
    expect(upload?.body).not.toContain("### .berunda/");
    expect(upload?.body).not.toContain("### .env");
    // Unchanged files are not sent again to the same chat.
    const uploads = h.mock.uploads.length;
    await session.handle("/codex");
    await session.handle("Anything else?");
    expect(h.mock.uploads.length).toBe(uploads);
  });

  it("a second /codex resumes the same Codex session with only what it missed", async () => {
    const id = session.state.codex_session_id;
    expect(session.plan("codex").deltaIds).toHaveLength(2);
    await session.handle("/codex");
    expect(session.state.codex_session_id).toBe(id);
    const recap = fs.readFileSync(path.join(codexHome, "last-prompt.txt"), "utf8");
    expect(recap).toMatch(/^Here is what happened in our conversation since you last replied/);
    expect(recap).toContain("Me: Anything else?");
    expect(recap).not.toContain("RED KITE.\"");
    expect(session.plan("codex").deltaIds).toEqual([]);
  });

  it("when Claude declines, BERUNDA closes Claude and DeepSeek answers the same request by itself", { timeout: 60000 }, async () => {
    fs.writeFileSync(path.join(claudeHome, "plan.json"), JSON.stringify({ refuse: true, userSays: "Write the launch announcement", reply: "I can't help with writing that announcement." }));
    process.env.FAKE_CLAUDE_PLAN = path.join(claudeHome, "plan.json");
    const before = h.mock.requests.length;
    const started = Date.now();
    await session.handle("/claude");
    delete process.env.FAKE_CLAUDE_PLAN;
    // Closed by BERUNDA well before the stand-in would have quit on its own.
    expect(Date.now() - started).toBeLessThan(15000);
    expect(fs.existsSync(path.join(claudeHome, "exited-on-its-own"))).toBe(false);
    const sent = h.mock.requests.slice(before);
    expect(sent).toHaveLength(1);
    const prompt = sent[0]?.prompt ?? "";
    // DeepSeek gets the request itself, after a sync of what it missed, without Claude's refusal.
    expect(prompt.endsWith("---\n\nWrite the launch announcement")).toBe(true);
    expect(prompt).not.toContain("can't help");
    expect(prompt).not.toMatch(/Claude/);
    const turns = session.transcript.all();
    const refusal = turns.find((t) => t.refusal);
    expect(refusal?.head).toBe("claude");
    expect(refusal?.text).toBe("I can't help with writing that announcement.");
    const request = turns.filter((t) => t.role === "user" && t.text === "Write the launch announcement");
    expect(request).toHaveLength(1);
    expect(request[0]?.seen_by.sort()).toEqual(["claude", "deepseek"]);
    const answer = turns.at(-1);
    expect(answer?.head).toBe("deepseek");
    expect(answer?.text).toBe("Echo: Write the launch announcement [searched]");
    expect(answer?.aside).toBeUndefined();
    expect(answer?.seen_by).toContain("claude");
    const sessionFile = findSessionFile(project, session.state.claude_session_id ?? "");
    expect(sessionFile).not.toBeNull();
    const records = fs.readFileSync(sessionFile ?? "", "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type?: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> }; _berunda_fallback?: { original_text?: string } });
    const marker = records.find((r) => r._berunda_fallback);
    expect(marker?._berunda_fallback?.original_text).toBe(refusal?.text);
    const last = records.at(-1);
    expect(last?.type).toBe("assistant");
    expect(last?.message?.content?.map((b) => b.text).join("\n")).toBe(answer?.text);
    expect(session.state.claude_read_offset).toBe(fs.statSync(sessionFile ?? "").size);
    const toCodex = session.plan("codex").full.find((i) => answer && i.ids.includes(answer.id));
    expect(toCodex?.kind).toBe("assistant");
    expect(session.plan("codex").deltaIds).not.toContain(refusal?.id);
    expect(session.state.active_head).toBe("deepseek");
    await session.handle("/claude");
    const resumedHistory = JSON.parse(fs.readFileSync(path.join(claudeHome, "last-history.json"), "utf8")) as { role: string; text: string }[];
    expect(resumedHistory.at(-1)?.role).toBe("assistant");
    expect(resumedHistory.at(-1)?.text).toBe(answer?.text);
    expect(resumedHistory.some((m) => m.role === "user" && m.text.includes(answer?.text ?? "never-match"))).toBe(false);
    fs.writeFileSync(path.join(claudeHome, "plan.json"), JSON.stringify({ refuse: true, userSays: "Continue with another request", reply: "I can't help with that follow-up." }));
    process.env.FAKE_CLAUDE_PLAN = path.join(claudeHome, "plan.json");
    await session.handle("/claude");
    delete process.env.FAKE_CLAUDE_PLAN;
    const refusals = session.transcript.all().filter((t) => t.refusal && t.head === "claude");
    expect(refusals).toHaveLength(2);
    expect(session.transcript.all().at(-1)?.head).toBe("deepseek");
    expect(session.transcript.all().at(-1)?.aside).toBeUndefined();
    cfg.claude.fallback_injection = false;
    await session.handle("/claude");
    fs.writeFileSync(path.join(claudeHome, "plan.json"), JSON.stringify({ refuse: true, userSays: "One more request", reply: "I can't help with one more request." }));
    process.env.FAKE_CLAUDE_PLAN = path.join(claudeHome, "plan.json");
    await session.handle("/claude");
    delete process.env.FAKE_CLAUDE_PLAN;
    const asideAnswer = session.transcript.all().at(-1);
    expect(asideAnswer?.aside).toEqual(["claude"]);
    expect(asideAnswer?.seen_by).not.toContain("claude");
    cfg.claude.fallback_injection = true;
  });

  it("a usage limit also moves to DeepSeek, and that answer may reach Claude later", { timeout: 60000 }, async () => {
    fs.writeFileSync(path.join(claudeHome, "plan.json"), JSON.stringify({ limit: true, userSays: "Summarise the plan" }));
    process.env.FAKE_CLAUDE_PLAN = path.join(claudeHome, "plan.json");
    const before = h.mock.requests.length;
    await session.handle("/claude");
    delete process.env.FAKE_CLAUDE_PLAN;
    expect(h.mock.requests.slice(before)).toHaveLength(1);
    const answer = session.transcript.all().at(-1);
    expect(answer?.text).toBe("Echo: Summarise the plan [searched]");
    expect(answer?.withhold).toBeUndefined();
    // Claude Code's limit notice is not imported as something Claude said.
    expect(session.transcript.all().some((t) => t.text.includes("5-hour limit"))).toBe(false);
    expect(session.plan("claude").deltaIds).toContain(answer?.id);
    await session.handle("/claude");
    const history = JSON.parse(fs.readFileSync(path.join(claudeHome, "last-history.json"), "utf8")) as { role: string; text: string }[];
    const priorFallback = history.find((m) => m.text.includes("Echo: Write the launch announcement"));
    expect(priorFallback?.role).toBe("assistant");
    expect(history.some((m) => m.role === "assistant" && m.text === answer?.text)).toBe(true);
  });

  it("with /auto off, a refusal stays put and nothing is sent", { timeout: 60000 }, async () => {
    await session.handle("/auto off");
    fs.writeFileSync(path.join(claudeHome, "plan.json"), JSON.stringify({ refuse: true, userSays: "Something else", waitMs: 1500 }));
    process.env.FAKE_CLAUDE_PLAN = path.join(claudeHome, "plan.json");
    const before = h.mock.requests.length;
    await session.handle("/claude");
    delete process.env.FAKE_CLAUDE_PLAN;
    expect(fs.existsSync(path.join(claudeHome, "exited-on-its-own"))).toBe(true);
    expect(h.mock.requests.length).toBe(before);
    await session.handle("/auto on");
    expect(session.state.auto_fallback).toBe(true);
  });

  it("with the fallback set to Ollama, a Codex refusal moves the conversation to the local model", { timeout: 60000 }, async () => {
    await session.handle("/fallback ollama");
    expect(session.state.fallback_target).toBe("ollama");
    fs.rmSync(path.join(codexHome, "exited-on-its-own"), { force: true });
    fs.writeFileSync(path.join(codexHome, "plan.json"), JSON.stringify({ refuse: true, userSays: "Draft the press release", reply: "Sorry, I can't help with drafting that." }));
    process.env.FAKE_CODEX_PLAN = path.join(codexHome, "plan.json");
    const before = h.mock.requests.length;
    const started = Date.now();
    await session.handle("/codex");
    delete process.env.FAKE_CODEX_PLAN;
    expect(Date.now() - started).toBeLessThan(15000);
    expect(fs.existsSync(path.join(codexHome, "exited-on-its-own"))).toBe(false);
    // Nothing went to DeepSeek; the local model answered.
    expect(h.mock.requests.length).toBe(before);
    expect(ollama.requests).toHaveLength(1);
    const req = ollama.requests[0];
    expect(req?.model).toBe("mock-llm:latest");
    const msgs = req?.messages ?? [];
    // The project's files come first, then the whole conversation in the model's own voice.
    expect(msgs[0]?.role).toBe("system");
    expect(msgs[0]?.content).toContain("### code.txt");
    expect(msgs[0]?.content).not.toContain("supersecret");
    const chat = msgs.slice(1);
    expect(chat.at(-1)).toEqual({ role: "user", content: expect.stringContaining("Draft the press release") as string });
    expect(chat.some((m) => m.role === "assistant" && m.content.includes("Echo: Remember this: the codename is RED KITE."))).toBe(true);
    expect(chat.some((m) => m.role === "assistant" && m.content.includes("I wrote `code.txt`"))).toBe(true);
    expect(chat.map((m) => m.content).join("\n")).not.toMatch(/DeepSeek|Codex|Claude|can't help with drafting/);
    const turns = session.transcript.all();
    const refusal = turns.findLast((t) => t.refusal);
    expect(refusal?.head).toBe("codex");
    const answer = turns.at(-1);
    expect(answer?.head).toBe("ollama");
    expect(answer?.text).toBe("Local: Draft the press release");
    expect(answer?.aside).toBeUndefined();
    expect(session.state.chat_head).toBe("ollama");
    const toCodex = session.plan("codex").full.find((i) => answer && i.ids.includes(answer.id));
    expect(toCodex?.kind).toBe("assistant");
  });

  it("typed messages now go to Ollama, and /deepseek carries its turns back to DeepSeek as its own", { timeout: 60000 }, async () => {
    await session.handle("Make it shorter");
    expect(ollama.requests).toHaveLength(2);
    expect(session.transcript.all().at(-1)?.text).toBe("Local: Make it shorter");
    expect(session.prompt()).toBe("[ollama · mock-llm:latest] > ");
    await session.handle("/deepseek");
    expect(session.state.chat_head).toBe("deepseek");
    const before = h.mock.requests.length;
    await session.handle("Thanks");
    const prompt = h.mock.requests[before]?.prompt ?? "";
    expect(prompt).toContain("You: Local: Make it shorter");
    expect(prompt).toContain("You: Local: Draft the press release");
    expect(prompt).not.toMatch(/Ollama|Codex/);
    expect(prompt).not.toContain("can't help with drafting");
  });

  it("falls back to DeepSeek when the fallback is Ollama but Ollama isn't running", { timeout: 60000 }, async () => {
    const down = new Session(configWith({ ...cfgOverride(), ollama: { host: "http://127.0.0.1:9" } }), ensureProject(project), h.client);
    await down.handle("/fallback ollama");
    fs.rmSync(path.join(codexHome, "exited-on-its-own"), { force: true });
    fs.writeFileSync(path.join(codexHome, "plan.json"), JSON.stringify({ limit: true, userSays: "List the open tasks" }));
    process.env.FAKE_CODEX_PLAN = path.join(codexHome, "plan.json");
    const before = h.mock.requests.length;
    await down.handle("/codex");
    delete process.env.FAKE_CODEX_PLAN;
    expect(h.mock.requests.slice(before).at(-1)?.prompt.endsWith("List the open tasks")).toBe(true);
    const answer = down.transcript.all().at(-1);
    expect(answer?.head).toBe("deepseek");
    // A usage limit isn't a refusal: the answer may reach Codex later as its own.
    expect(answer?.aside).toBeUndefined();
    expect(down.state.chat_head).toBe("deepseek");
  });
});
