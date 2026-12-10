import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, configWith } from "../../src/core/config.js";
import { Transcript } from "../../src/core/transcript.js";
import { actionNote, mergeReads } from "../../src/handoff/actions.js";
import { planHandoff, previewLine, selectDelta, withSummary } from "../../src/handoff/pipeline.js";
import { renderClaudeFallbackPrompt, renderClaudeMessages, renderDeepSeekSync } from "../../src/handoff/render.js";
import { rewriteSelfReferences } from "../../src/handoff/rewrite.js";
import { compactText, stripText } from "../../src/handoff/text.js";
import { FIXTURES, tmpDir } from "../helpers.js";

function load(name: string): Transcript {
  const dir = tmpDir();
  const f = path.join(dir, "session.jsonl");
  fs.copyFileSync(path.join(FIXTURES, "conversations", name), f);
  return Transcript.open(f);
}

describe("self-reference rewriting", () => {
  it("neutralizes a model naming itself", () => {
    expect(rewriteSelfReferences("As DeepSeek, I'd suggest a token bucket.", "deepseek")).toBe("I'd suggest a token bucket.");
    expect(rewriteSelfReferences("I'm Claude, an AI assistant made by Anthropic. Sure.", "claude")).toBe("I'm your assistant. Sure.");
    expect(rewriteSelfReferences("I am DeepSeek-V3, here to help.", "deepseek")).toBe("I'm your assistant, here to help.");
    expect(rewriteSelfReferences("As Claude Code, my plan is simple.", "claude")).toBe("My plan is simple.");
    expect(rewriteSelfReferences("Claude here! Let's start.", "claude")).toBe("Let's start.");
    expect(rewriteSelfReferences("My name is DeepSeek.", "deepseek")).toBe("I'm your assistant.");
    expect(rewriteSelfReferences("Honestly, as Claude, I can't say.", "claude")).toBe("Honestly, I can't say.");
  });
  it("leaves other mentions alone", () => {
    const s = "The Claude Code CLI and the DeepSeek API both stream.";
    expect(rewriteSelfReferences(s, "claude")).toBe(s);
    expect(rewriteSelfReferences(s, "deepseek")).toBe(s);
    expect(rewriteSelfReferences("I'm Claude.", "deepseek")).toBe("I'm Claude.");
  });
});

describe("strip", () => {
  it("removes reasoning, citations and sign-off boilerplate", () => {
    const s = stripText("Answer.[citation:1]\n\n<think>hidden</think>\n\n\n\nMore.\n\nI hope this helps!\n\nLet me know if you have any other questions!");
    expect(s).toBe("Answer.\n\nMore.");
  });
  it("keeps boilerplate-like text in the middle", () => {
    expect(stripText("Hope this helps!\n\nReal content.")).toBe("Hope this helps!\n\nReal content.");
  });
  it("empties whitespace-only turns", () => {
    expect(stripText("  \n\n ")).toBe("");
  });
});

describe("compaction", () => {
  it("keeps the substance of a long turn", () => {
    const long = "First paragraph explains the plan in detail. ".repeat(8) + "\n\n" + "Second paragraph has a key sentence. Then filler. ".repeat(10) + "\n\n```js\n" + "line();\n".repeat(30) + "```";
    const c = compactText(long);
    expect(c.length).toBeLessThan(long.length / 2);
    expect(c).toContain("Second paragraph has a key sentence.");
    expect(c).toContain("more lines");
    expect((c.match(/```/g) ?? []).length % 2).toBe(0);
  });
  it("leaves short text untouched", () => {
    expect(compactText("short")).toBe("short");
  });
});

describe("action notes", () => {
  it("speaks in the target's voice", () => {
    expect(actionNote({ kind: "edit", target: "src/auth.py", result: "+12 −3" }, "you")).toBe("You edited `src/auth.py` (+12 −3)");
    expect(actionNote({ kind: "run", target: "npm test", result: "exit 1" }, "you")).toBe("You ran `npm test` → exit 1");
    expect(actionNote({ kind: "edit", target: "a.ts", result: "+1 −0" }, "i")).toBe("I edited `a.ts` (+1 −0)");
  });
  it("merges consecutive reads", () => {
    const m = mergeReads([
      { id: 1, action: { kind: "read", target: "a", result: "" } },
      { id: 2, action: { kind: "read", target: "b", result: "" } },
      { id: 3, action: { kind: "edit", target: "a", result: "+1 −1" } },
      { id: 4, action: { kind: "read", target: "c", result: "" } },
    ]);
    expect(m).toHaveLength(3);
    expect(m[0]?.ids).toEqual([1, 2]);
    expect(actionNote(m[0]?.action ?? { kind: "other", target: "", result: "" }, "you")).toBe("You read 2 files: a, b");
  });
});

describe("pipeline on recorded DeepSeek conversation → Claude", () => {
  const t = load("deepseek-coding.jsonl");
  const plan = planHandoff(t.all(), "claude", DEFAULT_CONFIG);

  it("selects every turn Claude hasn't seen", () => {
    expect(selectDelta(t.all(), "claude").map((x) => x.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(plan.deltaIds).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
  it("strips, rewrites and drops empty turns", () => {
    const text = plan.full.map((i) => i.text).join("\n");
    expect(text).not.toMatch(/As DeepSeek/);
    expect(text).not.toMatch(/I'm DeepSeek/);
    expect(text).not.toContain("hidden");
    expect(text).not.toContain("<think>");
    expect(text).not.toContain("[citation:");
    expect(text).not.toContain("I hope this helps");
    expect(text).toContain("LOGIN_MAX_ATTEMPTS = 5");
    expect(plan.full).toHaveLength(6);
  });
  it("keeps the user's own words verbatim", () => {
    expect(plan.full[2]?.text).toBe("Who made you, by the way?");
  });
  it("dedupes a code block repeated within the delta", () => {
    const sixth = plan.full[5]?.text ?? "";
    expect(sixth).toContain("[same as the code in turn 2, starting `def login(user, password):`]");
    expect(sixth).not.toContain("session.save()");
  });
  it("is small enough to go word for word without a preview", () => {
    expect(plan.tier).toBe("verbatim");
    expect(plan.needsPreview).toBe(false);
    expect(previewLine(plan)).toMatch(/^handoff → claude: ~\d+ tokens$/);
  });
  it("renders alternating Claude messages with DeepSeek's replies as Claude's", () => {
    const msgs = renderClaudeMessages(plan.full);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(msgs[1]?.text).toContain("token bucket");
  });
});

describe("pipeline on recorded Claude work → DeepSeek", () => {
  const t = load("claude-session.jsonl");
  const plan = planHandoff(t.all(), "deepseek", DEFAULT_CONFIG);

  it("selects only Claude's part", () => {
    expect(plan.deltaIds).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
  it("turns tool calls into notes in DeepSeek's own voice", () => {
    const notes = plan.full.filter((i) => i.kind === "action").map((i) => i.text);
    expect(notes).toEqual([
      "You read 3 files: src/auth.py, src/limiter.py, tests/test_auth.py",
      "You edited `src/auth.py` (+12 −3)",
      "You ran `npm test` → exit 1",
      "You ran `npm test` → exit 0",
    ]);
  });
  it("dedupes code DeepSeek already holds", () => {
    const reply = plan.full.find((i) => i.text.includes("limiter wasn't reset"))?.text ?? "";
    expect(reply).toContain("[same as the code in turn 2");
  });
  it("rewrites Claude's self-references", () => {
    const all = plan.full.map((i) => i.text).join("\n");
    expect(all).not.toMatch(/Claude/);
    expect(all).toContain("I'll start by reading the files.");
    expect(all).not.toContain("anything else I can help");
  });
  it("renders a sync message that carries the next user message", () => {
    const msg = renderDeepSeekSync(plan.full, "Now add a log line.");
    expect(msg).toMatch(/^\[Conversation sync/);
    expect(msg).toContain("Me: Implement it and run the tests.");
    expect(msg).toContain("You: I'm your assistant, and I'll implement this now.");
    expect(msg).toContain("→ You edited `src/auth.py` (+12 −3)");
    expect(msg.endsWith("---\n\nNow add a log line.")).toBe(true);
    expect(msg).not.toMatch(/Claude|DeepSeek/);
  });
  it("marks seen only what was delivered, and the next delta is empty", () => {
    t.markSeen("deepseek", plan.deltaIds);
    expect(planHandoff(t.all(), "deepseek", DEFAULT_CONFIG).deltaIds).toEqual([]);
  });
});

describe("tiers on a recorded long conversation", () => {
  it("compacts locally between the thresholds", () => {
    const t = load("long-research.jsonl");
    const plan = planHandoff(t.all(), "claude", DEFAULT_CONFIG);
    expect(plan.fullTokens).toBeGreaterThan(DEFAULT_CONFIG.handoff.local_compact_max_tokens);
    expect(plan.tier).toBe("compact");
    expect(plan.compactTokens).toBeLessThanOrEqual(DEFAULT_CONFIG.handoff.local_compact_max_tokens);
    expect(plan.needsPreview).toBe(true);
    // latest turns word for word
    const keep = DEFAULT_CONFIG.handoff.keep_last_turns;
    expect(plan.compact.slice(-keep)).toEqual(plan.full.slice(-keep));
    // early facts survive compaction
    expect(plan.compact[0]?.text).toContain("BLUE HERON");
    expect(previewLine(plan)).toMatch(/^handoff → claude: ~[\d.]+k tokens \(compacted from [\d.]+k\)$/);
  });

  it("asks the source model for a summary above the top threshold", () => {
    const t = load("long-research.jsonl");
    const cfg = configWith({ handoff: { verbatim_max_tokens: 2000, local_compact_max_tokens: 4000, keep_last_turns: 4 } });
    const plan = planHandoff(t.all(), "claude", cfg);
    expect(plan.tier).toBe("summary");
    expect(plan.keep).toHaveLength(4);
    expect(plan.summarized.length + plan.keep.length).toBe(plan.full.length);
    const items = withSummary(plan, "We set out to migrate the cache (codename BLUE HERON). I proposed 40 steps.");
    const msgs = renderClaudeMessages(items);
    expect(msgs[0]?.role).toBe("user");
    expect(msgs[1]?.role).toBe("assistant");
    expect(msgs[1]?.text).toContain("BLUE HERON");
    for (let i = 1; i < msgs.length; i++) expect(msgs[i]?.role).not.toBe(msgs[i - 1]?.role);
    expect(previewLine(plan)).toContain("deepseek summary + last 4 turns");
  });
});

describe("fallback prompt", () => {
  it("labels turns and asks Claude to continue", () => {
    const t = load("deepseek-coding.jsonl");
    const p = renderClaudeFallbackPrompt(planHandoff(t.all(), "claude", DEFAULT_CONFIG).full);
    expect(p).toContain("Me: I want to add rate limiting");
    expect(p).toContain("You: I'd suggest a token bucket per IP.");
  });
});
