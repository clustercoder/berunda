import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Transcript } from "../../src/core/transcript.js";
import { tmpDir } from "../helpers.js";

function file(): string {
  return path.join(tmpDir(), ".berunda", "session.jsonl");
}

describe("Transcript", () => {
  it("assigns monotonic ids and caches token counts", () => {
    const t = Transcript.open(file());
    const a = t.append({ role: "user", text: "hello there" });
    const b = t.append({ role: "assistant", head: "deepseek", text: "hi", seen_by: ["deepseek"] });
    expect(a.id).toBe(1);
    expect(b.id).toBe(2);
    expect(a.tokens).toBeGreaterThan(0);
  });

  it("persists turns and seen_by across reopen, append-only", () => {
    const f = file();
    const t = Transcript.open(f);
    t.append({ role: "user", text: "one", seen_by: ["deepseek"] });
    t.append({ role: "assistant", head: "deepseek", text: "two", seen_by: ["deepseek"] });
    const before = fs.readFileSync(f, "utf8");
    t.markSeen("claude", [1, 2]);
    const after = fs.readFileSync(f, "utf8");
    expect(after.startsWith(before)).toBe(true); // never rewritten in place
    const r = Transcript.open(f);
    expect(r.all().map((x) => x.seen_by)).toEqual([
      ["deepseek", "claude"],
      ["deepseek", "claude"],
    ]);
    expect(r.unseenBy("claude")).toHaveLength(0);
    const c = r.append({ role: "user", text: "three" });
    expect(c.id).toBe(3);
  });

  it("markSeen ignores already-seen and unknown ids", () => {
    const f = file();
    const t = Transcript.open(f);
    t.append({ role: "user", text: "x", seen_by: ["claude"] });
    const size = fs.statSync(f).size;
    t.markSeen("claude", [1, 99]);
    expect(fs.statSync(f).size).toBe(size);
  });

  it("drops an incomplete final line after a crash", () => {
    const f = file();
    const t = Transcript.open(f);
    t.append({ role: "user", text: "kept" });
    fs.appendFileSync(f, '{"kind":"turn","id":2,"role":"assist');
    const r = Transcript.open(f);
    expect(r.all()).toHaveLength(1);
    expect(r.recoveredBytes).toBeGreaterThan(0);
    expect(fs.readFileSync(f, "utf8").endsWith("\n")).toBe(true);
    expect(r.append({ role: "user", text: "next" }).id).toBe(2);
    expect(Transcript.open(f).all()).toHaveLength(2);
  });

  it("refuses a corrupt line in the middle of the file", () => {
    const f = file();
    const t = Transcript.open(f);
    t.append({ role: "user", text: "a" });
    fs.appendFileSync(f, "garbage\n");
    t.append({ role: "user", text: "b" });
    expect(() => Transcript.open(f)).toThrow(/Corrupt record/);
  });

  it("handles multi-byte text", () => {
    const f = file();
    const t = Transcript.open(f);
    t.append({ role: "user", text: "深度思考 — ünïcödé ✓" });
    expect(Transcript.open(f).all()[0]?.text).toBe("深度思考 — ünïcödé ✓");
  });
});
