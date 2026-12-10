import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Transcript } from "../../src/core/transcript.js";
import { transcriptMarkdown } from "../../src/export.js";
import { FIXTURES, tmpDir } from "../helpers.js";

describe("export", () => {
  it("writes the whole transcript as Markdown with speakers and action notes", () => {
    const f = path.join(tmpDir(), "s.jsonl");
    fs.copyFileSync(path.join(FIXTURES, "conversations", "claude-session.jsonl"), f);
    const md = transcriptMarkdown(Transcript.open(f).all(), "Test");
    expect(md.startsWith("# Test\n")).toBe(true);
    expect(md).toContain("## #1 · You");
    expect(md).toContain("## #2 · DeepSeek");
    expect(md).toContain("## #4 · Claude");
    expect(md).toContain("- *Claude:* Edited src/auth.py (+12 −3) (detail: `/detail 8`)");
  });
});
