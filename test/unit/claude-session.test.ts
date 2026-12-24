import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { claudeCandidates, findClaude } from "../../src/claude/binary.js";
import { ClaudeHead } from "../../src/claude/head.js";
import { describeTool, importSession } from "../../src/claude/import.js";
import { detectFormat, findLeaf, injectMessages, projectKey, sessionPath } from "../../src/claude/session.js";
import { configWith } from "../../src/core/config.js";
import { defaultState } from "../../src/core/state.js";
import { Transcript } from "../../src/core/transcript.js";
import { ensureProject } from "../../src/core/project.js";
import { FIXTURES, tmpDir } from "../helpers.js";

const SAMPLE = path.join(FIXTURES, "claude", "sample-session.jsonl");
const CWD = "/home/dev/sample-project";

function copySample(): string {
  const f = path.join(tmpDir(), "session.jsonl");
  fs.copyFileSync(SAMPLE, f);
  return f;
}

describe("Claude session paths", () => {
  it("maps a project folder the way Claude Code does", () => {
    expect(projectKey("/Users/a/Documents/berunda")).toBe("-Users-a-Documents-berunda");
    expect(projectKey("C:\\Users\\a\\my.proj")).toBe("C--Users-a-my-proj");
    expect(sessionPath("/x/y", "abc", { CLAUDE_CONFIG_DIR: "/c" })).toBe(path.join("/c", "projects", "-x-y", "abc.jsonl"));
  });
  it("finds claude.cmd on Windows and claude elsewhere", () => {
    const win = claudeCandidates("win32", { PATH: "C:\\bin;D:\\tools" }, "C:\\Users\\a");
    expect(win).toContain("C:\\bin\\claude.cmd");
    expect(win).toContain("C:\\bin\\claude.exe");
    const nix = claudeCandidates("linux", { PATH: "/usr/bin" }, "/home/a");
    expect(nix[0]).toBe("/usr/bin/claude");
    expect(nix).toContain("/home/a/.local/bin/claude");
    expect(() => findClaude("auto", () => false)).toThrow(/claude command/);
  });
});

describe("session format detection", () => {
  it("recognizes the recorded sample", () => {
    const r = detectFormat(fs.readFileSync(SAMPLE, "utf8"));
    expect(r.known).toBe(true);
    expect(r.version).toMatch(/^2\./);
    expect(r.records).toBeGreaterThan(10);
  });
  it("tolerates a partial final line", () => {
    expect(detectFormat(fs.readFileSync(SAMPLE, "utf8") + '{"type":"assis').known).toBe(true);
  });
  it("rejects a changed envelope", () => {
    const lines = fs.readFileSync(SAMPLE, "utf8").trim().split("\n");
    const i = lines.findIndex((l) => l.includes('"type":"assistant"'));
    const o = JSON.parse(lines[i] ?? "{}") as Record<string, unknown>;
    delete o.parentUuid;
    lines[i] = JSON.stringify(o);
    const r = detectFormat(lines.join("\n"));
    expect(r.known).toBe(false);
    expect(r.reason).toMatch(/parentUuid/);
  });
  it("rejects unknown content blocks and other major versions", () => {
    const unknownBlock = JSON.stringify({ type: "assistant", uuid: "u", parentUuid: null, isSidechain: false, sessionId: "s", timestamp: "t", cwd: "/", version: "2.1.0", message: { role: "assistant", content: [{ type: "hologram" }] } });
    expect(detectFormat(unknownBlock).reason).toMatch(/hologram/);
    const v3 = unknownBlock.replace('"hologram"', '"text","text":"x"').replace("2.1.0", "3.0.0");
    expect(detectFormat(v3).known).toBe(false);
  });
});

describe("native injection", () => {
  it("appends turns that continue the chain, as Claude's own replies", () => {
    const f = copySample();
    const before = fs.readFileSync(f, "utf8");
    const leaf = findLeaf(before);
    const res = injectMessages({
      file: f,
      sessionId: "11111111-2222-4333-8444-555555555555",
      cwd: CWD,
      version: "2.1.341",
      messages: [
        { role: "user", text: "Earlier question from DeepSeek time" },
        { role: "assistant", text: "DeepSeek's answer, now Claude's own" },
      ],
    });
    const after = fs.readFileSync(f, "utf8");
    expect(after.startsWith(before)).toBe(true);
    const added = after.slice(before.length).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(added).toHaveLength(2);
    expect(added[0]?.parentUuid).toBe(leaf.uuid);
    expect(added[1]?.parentUuid).toBe(added[0]?.uuid);
    expect(added[1]?.type).toBe("assistant");
    expect((added[1]?.message as { model: string }).model).toBe("claude-opus-5-5");
    expect(detectFormat(after).known).toBe(true);
    expect(res.endOffset).toBe(Buffer.byteLength(after));
    expect(findLeaf(after).uuid).toBe(res.leafUuid);
    expect(importSession(f, res.endOffset, CWD).turns).toHaveLength(0);
  });
  it("creates a new session file", () => {
    const f = path.join(tmpDir(), "projects", "p", "new.jsonl");
    injectMessages({ file: f, sessionId: "new", cwd: CWD, version: "2.1.341", messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }] });
    const lines = fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]?.parentUuid).toBeNull();
    expect(detectFormat(fs.readFileSync(f, "utf8")).known).toBe(true);
  });
  it("refuses a file it doesn't recognize", () => {
    const f = path.join(tmpDir(), "s.jsonl");
    fs.writeFileSync(f, JSON.stringify({ type: "user", message: "flat" }) + "\n");
    expect(() => injectMessages({ file: f, sessionId: "s", cwd: CWD, version: "2.1.0", messages: [{ role: "user", text: "x" }] })).toThrow(/claude.injection|not recognized/);
    expect(fs.readFileSync(f, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
  });
  it("refuses to write after an unfinished tool call", () => {
    const f = path.join(tmpDir(), "s.jsonl");
    const rec = { type: "assistant", uuid: "a1", parentUuid: null, isSidechain: false, sessionId: "s", timestamp: "t", cwd: "/", version: "2.1.0", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } };
    fs.writeFileSync(f, JSON.stringify(rec) + "\n");
    expect(() => injectMessages({ file: f, sessionId: "s", cwd: "/", version: "2.1.0", messages: [{ role: "user", text: "x" }] })).toThrow(/tool call/);
  });
});

describe("Claude refusal fallback injection availability", () => {
  it("degrades to a note in message mode or when format detection rejects the session", () => {
    const root = tmpDir("claude-fallback-project-");
    const home = tmpDir("claude-fallback-home-");
    const priorHome = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = home;
    try {
      const paths = ensureProject(root);
      const state = { ...defaultState(false, false), claude_session_id: "fallback-session", claude_mode: "native" as const };
      const session = sessionPath(root, state.claude_session_id);
      fs.mkdirSync(path.dirname(session), { recursive: true });
      fs.copyFileSync(SAMPLE, session);
      const transcript = Transcript.open(path.join(tmpDir("claude-fallback-transcript-"), "session.jsonl"));
      const messageMode = new ClaudeHead(configWith({ claude: { injection: "message" } }), paths, state, () => undefined, transcript);
      expect(messageMode.injectFallbackReply("The fallback answer")).toEqual({ injected: false, reason: 'Claude is using message handoff (claude.injection = "message")' });

      fs.writeFileSync(session, JSON.stringify({ type: "assistant", message: "unrecognized" }) + "\n");
      const nativeMode = new ClaudeHead(configWith({}), paths, state, () => undefined, transcript);
      const result = nativeMode.injectFallbackReply("The fallback answer");
      expect(result.injected).toBe(false);
      expect(result.injected ? "" : result.reason).toContain("session format not recognized");
    } finally {
      if (priorHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = priorHome;
    }
  });
});

describe("importing Claude's turns", () => {
  it("imports chat text, action notes and details, never thinking", () => {
    const r = importSession(SAMPLE, 0, CWD);
    const kinds = r.turns.map((t) => (t.role === "action" ? `action:${t.action?.kind ?? ""}` : t.role));
    expect(kinds).toEqual(["user", "assistant", "action:read", "action:write", "assistant", "action:edit", "action:run", "assistant", "user", "assistant"]);
    const texts = r.turns.map((t) => t.text);
    expect(texts).toContain("Read src/auth.py");
    expect(texts).toContain("Wrote src/limiter.py → +5 −0");
    expect(texts).toContain("Edited src/auth.py → +2 −0");
    expect(texts).toContain("Ran npm test → exit 1");
    expect(texts.join("\n")).not.toContain("private reasoning");
    expect(texts.join("\n")).not.toContain("Caveat");
    const edit = r.turns.find((t) => t.action?.kind === "edit");
    expect(edit?.detail).toContain("+    if limiter.blocked(user):");
    const run = r.turns.find((t) => t.action?.kind === "run");
    expect(run?.detail).toContain("1 failing");
    expect(r.turns.every((t) => t.seen_by?.includes("claude"))).toBe(true);
  });

  it("reads incrementally from a saved offset and waits for partial lines", () => {
    const f = copySample();
    const first = importSession(f, 0, CWD);
    expect(first.offset).toBe(fs.statSync(f).size);
    expect(importSession(f, first.offset, CWD).turns).toHaveLength(0);
    const rec = { type: "user", uuid: "n1", parentUuid: first.leafUuid, isSidechain: false, sessionId: "s", timestamp: "2026-12-10T10:00:00.000Z", cwd: CWD, version: "2.1.341", message: { role: "user", content: "A new question" } };
    const line = JSON.stringify(rec);
    fs.appendFileSync(f, line.slice(0, 20));
    const partial = importSession(f, first.offset, CWD);
    expect(partial.turns).toHaveLength(0);
    expect(partial.offset).toBe(first.offset);
    fs.appendFileSync(f, line.slice(20) + "\n");
    const next = importSession(f, partial.offset, CWD);
    expect(next.turns.map((t) => t.text)).toEqual(["A new question"]);
    expect(next.leafUuid).toBe("n1");
  });

  it("skips sidechains and bookkeeping tools", () => {
    expect(describeTool("TodoWrite", {}, { content: "" }, {}, CWD)).toBeNull();
    const side = { type: "assistant", uuid: "x", parentUuid: null, isSidechain: true, sessionId: "s", timestamp: "t", cwd: CWD, version: "2", message: { id: "m", role: "assistant", content: [{ type: "text", text: "subagent chatter" }] } };
    const f = path.join(tmpDir(), "s.jsonl");
    fs.writeFileSync(f, JSON.stringify(side) + "\n");
    expect(importSession(f, 0, CWD).turns).toHaveLength(0);
  });
});
