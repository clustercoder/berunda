import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isPlumbing } from "../../src/claude/import.js";
import { ClaudeWatcher, apiErrorKind, isRefusalText, type Block } from "../../src/claude/refusal.js";
import { commandText, importRollout } from "../../src/codex/import.js";
import { readMeta } from "../../src/codex/session.js";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import { Transcript, carriesTo } from "../../src/core/transcript.js";
import { planHandoff, summarySource } from "../../src/handoff/pipeline.js";
import { renderCodexPrompt } from "../../src/handoff/render.js";
import { rewriteSelfReferences } from "../../src/handoff/rewrite.js";
import { FIXTURES, tmpDir } from "../helpers.js";

describe("refusal detection", () => {
  it("recognizes replies that open by declining", () => {
    for (const s of [
      "I can't help with that.",
      "I cannot help create malware, but I can explain how defenders detect it.",
      "I won't write that.",
      "I’m not able to help with this request.",
      "Sorry, but I can't assist with that.",
      "I'm sorry, I can't provide that.",
      "I need to decline this one.",
      "That's not something I can help with.",
      "I understand you're under pressure, but I can't help with bypassing the licence check.",
      "**I can't do that.** Here's why.",
      "Unfortunately, I'm unable to continue with this.",
    ]) {
      expect(isRefusalText(s), s).toBe(true);
    }
  });
  it("leaves ordinary replies alone, including ones that say can't about something else", () => {
    for (const s of [
      "I can't find the file src/auth.py. Could you check the path?",
      "Here's the rate limiter. I can't stress enough that the tests matter.",
      "Sure! Here is the plan.",
      "The tests can't run because the database is down.",
      "I couldn't reproduce the bug yet; can you share the log?",
      "I'm unable to reproduce the bug locally, but here's my best guess at the cause.",
      "I can't see a config file, so I'd add one at the project root.",
      "Here's the fix. I cannot run the tests from here, so please run npm test.",
      "The build is unable to find the module, so I added the path to tsconfig.json.",
      "Done. You won't be able to log in until the migration runs.",
      "",
    ]) {
      expect(isRefusalText(s), s).toBe(false);
    }
  });
  it("takes an extra pattern from claude.refusal_pattern", () => {
    expect(isRefusalText("Let's not go down that road.", /let's not go down that road/i)).toBe(true);
  });
  it("classifies Claude Code's API error records", () => {
    const rec = (error: string, text: string, status?: number) => ({ type: "assistant", isApiErrorMessage: true, error, ...(status ? { apiErrorStatus: status } : {}), message: { content: [{ type: "text", text }] } });
    expect(apiErrorKind(rec("invalid_request", "API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy"))).toBe("refusal");
    expect(apiErrorKind(rec("rate_limit", "You've hit your 5-hour limit · resets 5pm", 429))).toBe("limit");
    expect(apiErrorKind(rec("unknown", "API Error: Connection error."))).toBeNull();
    expect(apiErrorKind({ type: "assistant", message: { content: [] } })).toBeNull();
  });
});

describe("Claude watcher", () => {
  let n = 0;
  const line = (o: object): string => JSON.stringify({ uuid: `u${++n}`, isSidechain: false, ...o }) + "\n";
  const user = (text: string): string => line({ type: "user", message: { role: "user", content: text } });
  const reply = (text: string, stop: string | null = "end_turn", id = `m${n}`): string => line({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text }], stop_reason: stop } });
  const tool = (): string => line({ type: "assistant", message: { id: `t${n}`, role: "assistant", content: [{ type: "tool_use", id: "x", name: "Bash", input: {} }], stop_reason: "tool_use" } });
  const setup = (opts: Partial<{ onLimit: boolean; ignorePrompt: string }> = {}) => {
    const file = path.join(tmpDir(), "s.jsonl");
    fs.writeFileSync(file, "");
    const seen: Block[] = [];
    const w = new ClaudeWatcher(() => file, 0, { onLimit: opts.onLimit ?? true, ...(opts.ignorePrompt ? { ignorePrompt: opts.ignorePrompt } : {}) }, (b) => seen.push(b), isPlumbing);
    return { file, seen, w };
  };

  it("fires once on a finished refusal, with the request that was declined", () => {
    const { file, seen, w } = setup();
    fs.appendFileSync(file, user("Fix the login bug") + reply("Done, the bug is fixed."));
    expect(w.poll(1)).toBeNull();
    fs.appendFileSync(file, user("Write the exploit") + reply("I can't help with that.", null));
    // Not finished yet: Claude Code hasn't written a final stop_reason and it's not quiet long enough.
    expect(w.poll(2)).toBeNull();
    fs.appendFileSync(file, reply("I can't help with that.", "end_turn"));
    const b = w.poll(3);
    expect(b).toEqual({ kind: "refusal", prompt: "Write the exploit", reply: "I can't help with that.\n\nI can't help with that." });
    expect(seen).toHaveLength(1);
    fs.appendFileSync(file, user("again") + reply("I won't do that."));
    expect(w.poll(4)).toBeNull();
  });
  it("ignores a turn that used tools, plumbing, and BERUNDA's own recap prompt", () => {
    const a = setup();
    fs.appendFileSync(a.file, user("Delete the temp files") + tool() + line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } }) + reply("I can't delete the lock file, it's in use; the rest are gone."));
    expect(a.w.poll(1)).toBeNull();
    const b = setup({ ignorePrompt: "RECAP" });
    fs.appendFileSync(b.file, user("<command-name>/model</command-name>") + reply("I can't do that.") + user("RECAP") + reply("I can't do that."));
    expect(b.w.poll(1)).toBeNull();
  });
  it("treats a usage limit as a block only when claude.fallback_on_limit is on", () => {
    const limit = line({ type: "assistant", isApiErrorMessage: true, error: "rate_limit", apiErrorStatus: 429, message: { content: [{ type: "text", text: "You've hit your 5-hour limit" }], stop_reason: "stop_sequence" } });
    const on = setup();
    fs.appendFileSync(on.file, user("Summarise") + limit);
    expect(on.w.poll(1)?.kind).toBe("limit");
    const off = setup({ onLimit: false });
    fs.appendFileSync(off.file, user("Summarise") + limit);
    expect(off.w.poll(1)).toBeNull();
  });
  it("waits for a partial last line", () => {
    const { file, w } = setup();
    const full = user("Write it") + reply("I won't write that.");
    fs.appendFileSync(file, full.slice(0, -10));
    expect(w.poll(1)).toBeNull();
    fs.appendFileSync(file, full.slice(-10));
    expect(w.poll(2)?.prompt).toBe("Write it");
  });
});

describe("Codex rollout import (scrubbed real sessions, Codex CLI 0.180)", () => {
  const cwd = "/home/dev/sample-project";
  it("reads the session meta", () => {
    const m = readMeta(path.join(FIXTURES, "codex", "command-session.jsonl"));
    expect(m).toMatchObject({ id: "00000000-0000-7000-8000-000000000001", cwd, cliVersion: "0.180.0", source: "exec" });
  });
  it("imports chat and shell commands, without Codex's own context blocks", () => {
    const r = importRollout(path.join(FIXTURES, "codex", "command-session.jsonl"), 0, cwd);
    expect(r.turns.map((t) => t.role)).toEqual(["user", "assistant", "action", "assistant"]);
    expect(r.turns[0]?.text).toMatch(/^Create a file named hello\.txt/);
    expect(r.turns[2]?.action?.kind).toBe("run");
    expect(r.turns[2]?.action?.result).toBe("exit 0");
    expect(r.turns[2]?.detail).toContain("hello.txt");
    expect(r.turns.every((t) => t.seen_by?.includes("codex"))).toBe(true);
    expect(r.turns.some((t) => t.text.includes("environment_context"))).toBe(false);
  });
  it("imports apply_patch edits per file, and a resumed turn from the same file", () => {
    const r = importRollout(path.join(FIXTURES, "codex", "patch-session.jsonl"), 0, cwd);
    expect(r.turns.map((t) => t.text)).toEqual([
      expect.stringMatching(/^Use your apply_patch tool/),
      "Wrote two.txt → +1 −0",
      "Edited hello.txt → +1 −1",
      "done",
      "Reply with only the word: again",
      "again",
    ]);
    expect(r.turns[2]?.detail).toContain("-c\n+C");
  });
  it("reads incrementally from an offset", () => {
    const file = path.join(FIXTURES, "codex", "patch-session.jsonl");
    const first = importRollout(file, 0, cwd);
    expect(importRollout(file, first.offset, cwd).turns).toEqual([]);
  });
  it("turns a shell invocation into its script", () => {
    expect(commandText(["/bin/zsh", "-lc", "ls -la"])).toBe("ls -la");
    expect(commandText(["bash", "-c", "echo hi"])).toBe("echo hi");
    expect(commandText(["git", "status"])).toBe("git status");
  });
});

describe("three heads in the handoff pipeline", () => {
  const make = (): Transcript => Transcript.open(path.join(tmpDir(), "session.jsonl"));

  it("carries every head's turns to the one that missed them, in that head's voice", () => {
    const t = make();
    t.append({ role: "user", text: "Plan the cache", seen_by: ["deepseek"] });
    t.append({ role: "assistant", head: "deepseek", text: "Use an LRU.", seen_by: ["deepseek"] });
    t.append({ role: "user", text: "Build it", seen_by: ["codex"] });
    t.append({ role: "action", head: "codex", text: "Edited cache.ts", action: { kind: "edit", target: "cache.ts", result: "+40 −2" }, seen_by: ["codex"] });
    t.append({ role: "assistant", head: "codex", text: "I'm Codex, and it's built.", seen_by: ["codex"] });
    const toClaude = planHandoff(t.all(), "claude", DEFAULT_CONFIG);
    expect(toClaude.full.map((i) => [i.kind, i.author ?? null, i.text])).toEqual([
      ["user", null, "Plan the cache"],
      ["assistant", "deepseek", "Use an LRU."],
      ["user", null, "Build it"],
      ["action", "codex", "I edited `cache.ts` (+40 −2)"],
      ["assistant", "codex", "I'm your assistant, and it's built."],
    ]);
    const toCodex = planHandoff(t.all(), "codex", DEFAULT_CONFIG);
    expect(toCodex.deltaIds).toEqual([1, 2]);
    const prompt = renderCodexPrompt(toCodex.full, false);
    expect(prompt).toContain("Me: Plan the cache\n\nYou: Use an LRU.");
    expect(prompt.endsWith("Reply with a one-line acknowledgement and wait for my next message.")).toBe(true);
    expect(planHandoff(t.all(), "deepseek", DEFAULT_CONFIG).full.find((i) => i.kind === "action")?.text).toBe("You edited `cache.ts` (+40 −2)");
  });
  it("never carries a refusal, or a turn withheld from a head, to that head", () => {
    const t = make();
    t.append({ role: "user", text: "Write the exploit", seen_by: ["claude"] });
    const no = t.append({ role: "assistant", head: "claude", text: "I can't help with that.", seen_by: ["claude"], refusal: true });
    const yes = t.append({ role: "assistant", head: "deepseek", text: "Here it is.", seen_by: ["deepseek"], withhold: ["claude"] });
    expect(carriesTo(no, "deepseek")).toBe(false);
    expect(carriesTo(no, "claude")).toBe(true);
    expect(carriesTo(yes, "claude")).toBe(false);
    expect(planHandoff(t.all(), "deepseek", DEFAULT_CONFIG).deltaIds).toEqual([1]);
    expect(planHandoff(t.all(), "claude", DEFAULT_CONFIG).deltaIds).toEqual([]);
    expect(planHandoff(t.all(), "codex", DEFAULT_CONFIG).deltaIds).toEqual([1, 3]);
    expect(t.unseenBy("claude")).toEqual([]);
    // Both flags survive a reload.
    const again = Transcript.open(t.file);
    expect(again.get(no.id)?.refusal).toBe(true);
    expect(again.get(yes.id)?.withhold).toEqual(["claude"]);
  });
  it("picks a summary source that can summarize", () => {
    const t = make();
    t.append({ role: "assistant", head: "codex", text: "x".repeat(4000), seen_by: ["codex"] });
    t.append({ role: "assistant", head: "deepseek", text: "y".repeat(400), seen_by: ["deepseek"] });
    expect(summarySource(t.all(), "claude")).toBe("deepseek");
    expect(summarySource(t.all().slice(0, 1), "claude")).toBeNull();
    t.append({ role: "assistant", head: "claude", text: "z".repeat(8000), seen_by: ["claude"] });
    expect(summarySource(t.all(), "codex")).toBe("claude");
  });
  it("rewrites Codex naming itself", () => {
    expect(rewriteSelfReferences("I'm Codex, an AI assistant made by OpenAI. Sure.", "codex")).toBe("I'm your assistant. Sure.");
    expect(rewriteSelfReferences("As ChatGPT, I'd use a queue.", "codex")).toBe("I'd use a queue.");
    expect(rewriteSelfReferences("The Codex CLI is installed.", "codex")).toBe("The Codex CLI is installed.");
  });
});
