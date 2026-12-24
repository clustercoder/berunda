import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Block } from "../../src/claude/refusal.js";
import { CodexWatcher, codexErrorKind } from "../../src/codex/watch.js";
import { configWith, DEFAULT_CONFIG } from "../../src/core/config.js";
import { Transcript } from "../../src/core/transcript.js";
import { ASIDE_INTRO, planHandoff } from "../../src/handoff/pipeline.js";
import { renderClaudeMessages } from "../../src/handoff/render.js";
import { rewriteSelfReferences, stripSignatures } from "../../src/handoff/rewrite.js";
import { resolveHost } from "../../src/ollama/client.js";
import { buildOllamaRequest } from "../../src/ollama/head.js";
import { isSecretPath, maskTokens, snapshotProject } from "../../src/workspace/snapshot.js";
import { tmpDir } from "../helpers.js";

describe("signatures", () => {
  it("drops tool signatures and sign-offs outside code", () => {
    const text = [
      "Committed the fix.",
      "",
      "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
      "",
      "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>",
      "— Codex",
    ].join("\n");
    expect(stripSignatures(text)).toBe("Committed the fix.");
  });
  it("keeps code blocks and ordinary mentions", () => {
    const text = "Use the Claude Code CLI.\n\n```\ngit commit -m x\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n```";
    expect(stripSignatures(text)).toBe(text);
  });
  it("rewrites a local model naming itself", () => {
    expect(rewriteSelfReferences("I'm Llama 3.2, an AI assistant made by Meta. Sure.", "ollama")).toBe("I'm your assistant. Sure.");
    expect(rewriteSelfReferences("As Qwen2.5, I'd use a map.", "ollama")).toBe("I'd use a map.");
  });
});

function transcript(): Transcript {
  return Transcript.open(path.join(tmpDir(), "session.jsonl"));
}

describe("a fallback answer after a refusal", () => {
  const tr = transcript();
  tr.append({ role: "user", text: "Write the announcement", seen_by: ["claude", "deepseek"] });
  tr.append({ role: "assistant", head: "claude", text: "I can't help with that.", seen_by: ["claude"], refusal: true });
  const answer = tr.append({ role: "assistant", head: "deepseek", text: "Here is the announcement.", seen_by: ["deepseek"], aside: ["claude"] });
  it("reaches the head that declined as the user's note, never as its own reply", () => {
    const plan = planHandoff(tr.all(), "claude", DEFAULT_CONFIG);
    expect(plan.full).toEqual([{ kind: "user", ids: [answer.id], text: `${ASIDE_INTRO}\n\nHere is the announcement.` }]);
    const msgs = renderClaudeMessages(plan.full);
    expect(msgs.every((m) => m.role === "user")).toBe(true);
  });
  it("reaches the other heads as their own reply, without the refusal", () => {
    const plan = planHandoff(tr.all(), "codex", DEFAULT_CONFIG);
    expect(plan.full.map((i) => [i.kind, i.text])).toEqual([
      ["user", "Write the announcement"],
      ["assistant", "Here is the announcement."],
    ]);
  });
});

describe("Ollama requests", () => {
  const cfg = configWith({ ollama: { context_tokens: 400 } });
  it("carry the whole conversation as the model's own turns, then the new message", () => {
    const tr = transcript();
    tr.append({ role: "user", text: "Hi", seen_by: ["deepseek"] });
    tr.append({ role: "assistant", head: "deepseek", text: "As DeepSeek, I say hello.", seen_by: ["deepseek"] });
    tr.append({ role: "action", head: "claude", text: "Edited a.ts", action: { kind: "edit", target: "a.ts", result: "+1 −0" }, seen_by: ["claude"] });
    const r = buildOllamaRequest(tr.all(), cfg, "Next?", "## files");
    expect(r.messages[0]?.role).toBe("system");
    expect(r.messages.slice(1)).toEqual([
      { role: "user", content: "Hi" },
      { role: "assistant", content: "I say hello.\n(I edited `a.ts` (+1 −0))" },
      { role: "user", content: "Next?" },
    ]);
    expect(r.dropped).toBe(0);
  });
  it("drop the oldest messages to fit the context window, and open on a user turn", () => {
    const tr = transcript();
    for (let i = 0; i < 12; i++) {
      tr.append({ role: "user", text: `question ${i} ${"x".repeat(80)}` });
      tr.append({ role: "assistant", head: "ollama", text: `answer ${i} ${"y".repeat(80)}` });
    }
    const r = buildOllamaRequest(tr.all(), cfg, "last", null);
    expect(r.dropped).toBeGreaterThan(0);
    expect(r.messages[0]?.role).toBe("user");
    expect(r.messages.at(-1)).toEqual({ role: "user", content: "last" });
  });
  it("resolve the server address", () => {
    expect(resolveHost("auto", {})).toBe("http://127.0.0.1:11434");
    expect(resolveHost("auto", { OLLAMA_HOST: "0.0.0.0:11500" })).toBe("http://127.0.0.1:11500");
    expect(resolveHost("http://gpu-box:11434/", {})).toBe("http://gpu-box:11434");
  });
  it("config checks the fallback target and host", () => {
    expect(() => configWith({ fallback: { target: "gpt" } })).toThrow(/fallback.target/);
    expect(() => configWith({ ollama: { host: "not a url" } })).toThrow(/ollama.host/);
  });
});

describe("project snapshot", () => {
  it("shares code but never secrets", () => {
    const root = tmpDir("berunda-ws-");
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, "node_modules", "x"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "app.ts"), "export const token = 'ghp_" + "a".repeat(36) + "';\n");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(root, ".env.example"), "SECRET=\n");
    fs.writeFileSync(path.join(root, "deploy.pem"), "x");
    fs.writeFileSync(path.join(root, "key.txt"), "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
    fs.writeFileSync(path.join(root, "logo.png"), Buffer.from([0x89, 0x50, 0, 1]));
    fs.writeFileSync(path.join(root, "node_modules", "x", "index.js"), "dep");
    const s = snapshotProject(root, { maxTotalBytes: 100000, maxFileBytes: 10000, maxFiles: 100 });
    expect(s.text).toContain("### src/app.ts");
    expect(s.text).toContain("[redacted]");
    expect(s.text).not.toContain("ghp_");
    expect(s.text).toContain("### .env.example");
    expect(s.text).not.toMatch(/### \.env\n|deploy\.pem|PRIVATE KEY|node_modules/);
    expect(s.skipped.secret).toBe(3);
    expect(s.skipped.binary).toBe(1);
    expect(snapshotProject(root, { maxTotalBytes: 100000, maxFileBytes: 10000, maxFiles: 100 }).hash).toBe(s.hash);
  });
  it("stays within its size budget", () => {
    const root = tmpDir("berunda-ws-");
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), "z".repeat(500));
    const s = snapshotProject(root, { maxTotalBytes: 2000, maxFileBytes: 10000, maxFiles: 100 });
    expect(s.included).toBeLessThan(10);
    expect(s.skipped.budget).toBe(10 - s.included);
    expect(s.text).toContain("## Not included");
  });
  it("names secret paths", () => {
    for (const p of [".env", ".env.local", "config/.npmrc", "id_ed25519", "auth.json", "secrets.yaml", ".aws/credentials", "gcp-service-account.json"]) expect(isSecretPath(p), p).toBe(true);
    for (const p of [".env.example", "src/env.ts", "README.md", "authors.json"]) expect(isSecretPath(p), p).toBe(false);
    expect(maskTokens("key=AKIAABCDEFGHIJKLMNOP")).toBe("key=[redacted]");
  });
});

describe("Codex watcher", () => {
  const rec = (payload: object): string => JSON.stringify({ timestamp: "t", type: "event_msg", payload }) + "\n";
  const item = (it: object): string => rec({ type: "item_completed", item: it });
  const setup = (): { file: string; w: CodexWatcher; seen: Block[] } => {
    const file = path.join(tmpDir(), "rollout.jsonl");
    fs.writeFileSync(file, "");
    const seen: Block[] = [];
    return { file, w: new CodexWatcher(() => file, 0, { onLimit: true, ignorePrompt: "RECAP" }, (b) => seen.push(b)), seen };
  };
  it("spots a refusal once the turn is complete", () => {
    const { file, w, seen } = setup();
    fs.appendFileSync(file, item({ type: "UserMessage", content: [{ type: "text", text: "Do it" }] }) + item({ type: "AgentMessage", content: [{ type: "Text", text: "I can't help with that." }] }));
    expect(w.poll(1)).toBeNull();
    fs.appendFileSync(file, rec({ type: "task_complete" }));
    expect(w.poll(2)).toEqual({ kind: "refusal", prompt: "Do it", reply: "I can't help with that." });
    expect(seen).toHaveLength(1);
  });
  it("ignores work, the recap prompt, and replies that only mention can't", () => {
    const { file, w } = setup();
    fs.appendFileSync(file, item({ type: "UserMessage", content: [{ type: "text", text: "RECAP" }] }) + item({ type: "AgentMessage", content: [{ type: "Text", text: "I can't help with that." }] }) + rec({ type: "task_complete" }));
    expect(w.poll(1)).toBeNull();
    fs.appendFileSync(file, item({ type: "UserMessage", content: [{ type: "text", text: "Fix it" }] }) + item({ type: "AgentMessage", content: [{ type: "Text", text: "I can't do that without reading the file first." }] }) + item({ type: "CommandExecution", command: ["sh", "-lc", "cat a"] }) + rec({ type: "task_complete" }));
    expect(w.poll(2)).toBeNull();
  });
  it("spots a usage limit from Codex's error event", () => {
    const { file, w } = setup();
    fs.appendFileSync(file, item({ type: "UserMessage", content: [{ type: "text", text: "Go" }] }) + rec({ type: "error", message: "You've hit your usage limit. Try again at 5:00 PM." }));
    expect(w.poll(1)?.kind).toBe("limit");
    expect(codexErrorKind("This request was flagged as potentially violating our usage policy")).toBe("refusal");
    expect(codexErrorKind("stream disconnected before completion")).toBeNull();
  });
});
