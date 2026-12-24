import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { wordmark } from "../../src/ui/banner.js";
import { MarkdownStream } from "../../src/ui/markdown.js";
import { colorLevel, fit, setColorLevel, stripAnsi, width, type ColorLevel } from "../../src/ui/theme.js";

let saved: ColorLevel;
beforeAll(() => {
  saved = colorLevel;
  setColorLevel(3);
});
afterAll(() => setColorLevel(saved));

/** Feed text in the given chunks and return the plain text plus the raw output. */
function render(chunks: string[]): { plain: string; raw: string } {
  const md = new MarkdownStream(true);
  let raw = "";
  for (const c of chunks) raw += md.push(c);
  raw += md.end();
  return { plain: stripAnsi(raw), raw };
}

describe("streamed Markdown", () => {
  it("styles headings, bullets, quotes and code fences", () => {
    const { plain } = render(["# Plan\n", "- one\n* two\n", "> note\n", "```ts\nconst a = 1;\n```\n", "done"]);
    expect(plain).toBe("▍ Plan\n• one\n• two\n│ note\n╭─ ts ───\n│ const a = 1;\n╰───\ndone");
  });
  it("gives the same text however the stream is chunked", () => {
    const text = "## Steps\n1. Run `npm ci` **first**\n- then *test*\n\n```\ncode **not bold**\n```\nend **bold** and `x`.";
    const whole = render([text]).plain;
    const chars = render(text.split("")).plain;
    const pairs = render(text.match(/.{1,2}/gs) ?? []).plain;
    expect(chars).toBe(whole);
    expect(pairs).toBe(whole);
    expect(whole).toContain("code **not bold**");
    expect(whole).toContain("end bold and x.");
    expect(whole).toContain("- then *test*".replace("- ", "• "));
  });
  it("turns **bold** on and off with real escape codes", () => {
    const { raw } = render(["a **b", "** c"]);
    expect(raw).toContain("\x1b[1mb\x1b[22m");
  });
  it("passes text through unchanged when disabled", () => {
    const md = new MarkdownStream(false);
    expect(md.push("# hi **x**")).toBe("# hi **x**");
    expect(md.end()).toBe("");
  });
});

describe("terminal text helpers", () => {
  it("measures display width without escape codes, wide characters as two", () => {
    expect(width("\x1b[1mabc\x1b[22m")).toBe(3);
    expect(width("深度")).toBe(4);
    expect(fit("abcdef", 4)).toBe("abc…");
    expect(fit("ab", 4)).toBe("ab  ");
  });
  it("builds the wordmark with every row the same width", () => {
    const rows = wordmark();
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((r) => Array.from(r).length)).size).toBe(1);
  });
});
