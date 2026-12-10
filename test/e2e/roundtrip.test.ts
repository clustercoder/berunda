import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Session } from "../../src/app.js";
import { configWith, type Config } from "../../src/core/config.js";
import { ensureProject } from "../../src/core/project.js";
import { sessionPath } from "../../src/claude/session.js";
import { tmpDir } from "../helpers.js";
import { startHarness, type Harness } from "./harness.js";

const FAKE = path.join(import.meta.dirname, "..", "fake-claude", process.platform === "win32" ? "claude.cmd" : "fake-claude.mjs");

describe("round trip DeepSeek → Claude → DeepSeek (mock DeepSeek, stand-in claude)", () => {
  let h: Harness;
  let project: string;
  let claudeHome: string;
  let cfg: Config;
  let session: Session;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    h = await startHarness();
    project = tmpDir("berunda-project-");
    fs.writeFileSync(path.join(project, "notes.txt"), "first line\n");
    claudeHome = tmpDir("claude-home-");
    process.env.CLAUDE_CONFIG_DIR = claudeHome;
    cfg = configWith({
      deepseek: { url: h.mock.url, min_send_gap_s: 0, reply_timeout_s: 30 },
      chrome: { profile_dir: h.profileDir, headless: true },
      claude: { binary: FAKE },
    });
    session = new Session(cfg, ensureProject(project), h.client);
  });
  afterAll(async () => {
    process.env = savedEnv;
    await h.close();
  });

  // The first send also opens the page in a cold Chrome: slow on Windows runners.
  it("chats with DeepSeek first", { timeout: 120000 }, async () => {
    await session.handle("Remember this: the codename is BLUE HERON.");
    const turns = session.transcript.all();
    expect(turns.map((t) => [t.role, t.head ?? null])).toEqual([
      ["user", null],
      ["assistant", "deepseek"],
    ]);
    expect(turns[1]?.text).toBe("Echo: Remember this: the codename is BLUE HERON. [searched]");
    expect(session.state.deepseek_chat_url).toMatch(/mock-1$/);
  });

  it("switches to Claude with DeepSeek's turns injected as Claude's own history", async () => {
    fs.writeFileSync(path.join(claudeHome, "plan.json"), JSON.stringify({ userSays: "Add a line to notes.txt", edit: { file: "notes.txt", add: "added by claude" }, after: "Added it." }));
    process.env.FAKE_CLAUDE_PLAN = path.join(claudeHome, "plan.json");
    await session.switchToClaude();
    delete process.env.FAKE_CLAUDE_PLAN;
    // What Claude saw when it started: the whole conversation, DeepSeek's reply as its own.
    const history = JSON.parse(fs.readFileSync(path.join(claudeHome, "last-history.json"), "utf8")) as { role: string; text: string }[];
    expect(history).toEqual([
      { role: "user", text: "Remember this: the codename is BLUE HERON." },
      { role: "assistant", text: "Echo: Remember this: the codename is BLUE HERON. [searched]" },
    ]);
    expect(session.state.claude_mode).toBe("native");
    // Claude edited the file for real.
    expect(fs.readFileSync(path.join(project, "notes.txt"), "utf8")).toBe("first line\nadded by claude\n");
    // And its turns were imported: chat text, action notes with details, no thinking.
    const imported = session.transcript.all().slice(2);
    expect(imported.map((t) => t.role)).toEqual(["user", "assistant", "action", "action", "assistant"]);
    expect(imported[2]?.text).toBe("Edited notes.txt → +1 −0");
    expect(imported[2]?.detail_ref).toMatch(/^details\//);
    expect(imported[3]?.text).toBe("Ran cat notes.txt → exit 0");
    expect(imported[4]?.text).toContain('The first thing you told me was: "Remember this: the codename is BLUE HERON."');
    expect(imported.map((t) => t.text).join("\n")).not.toContain("secret reasoning");
    expect(session.transcript.all().slice(0, 2).every((t) => t.seen_by.includes("claude"))).toBe(true);
    expect(session.state.active_head).toBe("deepseek");
  });

  it("brings Claude's work back to DeepSeek as its own, with the next message", async () => {
    const before = h.mock.requests.length;
    await session.handle("What is the codename, and what did you change?");
    const sent = h.mock.requests.slice(before);
    expect(sent).toHaveLength(1);
    const prompt = sent[0]?.prompt ?? "";
    expect(prompt).toMatch(/^\[Conversation sync/);
    expect(prompt).toContain("Me: Add a line to notes.txt");
    expect(prompt).toContain("→ You edited `notes.txt` (+1 −0)");
    expect(prompt).toContain("→ You ran `cat notes.txt` → exit 0");
    expect(prompt).toContain("You: Added it.");
    expect(prompt).not.toMatch(/Claude/);
    expect(prompt.endsWith("---\n\nWhat is the codename, and what did you change?")).toBe(true);
    expect(sent[0]?.chat_session_id).toBe("mock-1");
    // The transcript logs the user's own words, not the sync.
    const last = session.transcript.all().slice(-2);
    expect(last[0]?.text).toBe("What is the codename, and what did you change?");
    expect(session.plan("deepseek").deltaIds).toEqual([]);
  });

  it("a second switch injects only what Claude hasn't seen, and Claude still recalls the first turn", async () => {
    const file = sessionPath(project, session.state.claude_session_id ?? "");
    const linesBefore = fs.readFileSync(file, "utf8").trim().split("\n").length;
    expect(session.plan("claude").deltaIds).toHaveLength(2);
    await session.switchToClaude();
    const added = fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .slice(linesBefore)
      .map((l) => JSON.parse(l) as { type: string; message?: { content: unknown } });
    const injected = added.filter((r) => r.type === "user" || r.type === "assistant").slice(0, 2);
    expect(injected.map((r) => r.type)).toEqual(["user", "assistant"]);
    expect(injected[0]?.message?.content).toBe("What is the codename, and what did you change?");
    const history = JSON.parse(fs.readFileSync(path.join(claudeHome, "last-history.json"), "utf8")) as { role: string; text: string }[];
    expect(history[0]?.text).toBe("Remember this: the codename is BLUE HERON.");
    expect(session.plan("claude").deltaIds).toEqual([]);
  });

  it("/detail sends the full diff behind an action note to DeepSeek", async () => {
    const edit = session.transcript.all().find((t) => t.action?.kind === "edit");
    expect(edit).toBeDefined();
    const before = h.mock.requests.length;
    await session.handle(`/detail ${edit?.id ?? 0}`);
    const prompt = h.mock.requests[before]?.prompt ?? "";
    expect(prompt).toContain("+added by claude");
    expect(prompt).toContain("Edited notes.txt");
    const logged = session.transcript.all().at(-2);
    expect(logged?.text).toMatch(/^\[\/detail \d+\]/);
    // Claude made that edit itself: the detail isn't carried back to it.
    expect(logged?.seen_by).toEqual(["deepseek", "claude"]);
  });

  it("/attach uploads a project file to DeepSeek", async () => {
    const before = h.mock.uploads.length;
    await session.handle("/attach notes.txt What does this file say?");
    expect(h.mock.uploads.slice(before).map((u) => u.name)).toEqual(["notes.txt"]);
    expect(h.mock.requests.at(-1)?.prompt).toBe("What does this file say?");
    expect(session.transcript.all().at(-2)?.text).toBe("What does this file say?\n[attached notes.txt]");
  });

  it("/status and /history report without sending anything", async () => {
    const before = h.mock.requests.length;
    await session.handle("/status");
    await session.handle("/history 3");
    await session.handle("/think off");
    expect(session.state.think).toBe(false);
    expect(session.prompt()).toBe("[deepseek · search] > ");
    await session.handle("/think on");
    expect(h.mock.requests.length).toBe(before);
    expect(session.historyLines(2)).toHaveLength(2);
  });

  it("falls back to message handoff when the session format isn't recognized", async () => {
    const file = sessionPath(project, session.state.claude_session_id ?? "");
    fs.appendFileSync(file, JSON.stringify({ type: "assistant", uuid: "z", parentUuid: null, isSidechain: false, sessionId: "s", timestamp: "t", cwd: project, version: "2.1.341", message: { role: "assistant", content: [{ type: "hologram" }] } }) + "\n");
    await session.handle("One more DeepSeek message");
    expect(session.claude.decideMode().mode).toBe("message");
    await session.switchToClaude();
    expect(session.state.claude_mode).toBe("message");
    const msgFile = sessionPath(project, session.state.claude_session_id ?? "");
    const first = JSON.parse(fs.readFileSync(msgFile, "utf8").split("\n")[0] ?? "{}") as { message: { content: string } };
    // claude.cmd (Windows) can't take a multi-line argument: the recap then travels as an @file mention.
    const ref = /^Our conversation so far is in @(\S+)\./.exec(first.message.content)?.[1];
    const recap = ref ? fs.readFileSync(path.join(project, ref), "utf8") : first.message.content;
    expect(ref !== undefined).toBe(process.platform === "win32");
    expect(recap).toContain("Me: One more DeepSeek message");
    expect(recap).toContain("You: Echo: One more DeepSeek message");
    // The recap prompt is plumbing: not imported as a user turn.
    expect(session.transcript.all().some((t) => t.role === "user" && t.text.startsWith("Here is our conversation so far"))).toBe(false);
  });
});
