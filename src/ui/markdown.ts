import { PALETTE, SGR, colorLevel, fgCode, t } from "./theme.js";

/**
 * Styles Markdown as it streams in, chunk by chunk, without waiting for the
 * whole reply: headings, bullets, quotes, rules, fenced code (with a gutter),
 * `inline code` and **bold**. A chunk ending in the middle of a marker is held
 * back until the next chunk decides it.
 */
export class MarkdownStream {
  private buf = "";
  private lineStart = true;
  private inFence = false;
  private line: "text" | "heading" | "quote" | "code" = "text";
  private bold = false;
  private code = false;

  constructor(
    private readonly enabled: boolean,
    private readonly accent: string = PALETTE.deepseek,
  ) {}

  push(chunk: string): string {
    if (!this.enabled || !colorLevel) return chunk;
    this.buf += chunk.replace(/\r\n/g, "\n");
    return this.drain(false);
  }

  end(): string {
    if (!this.enabled || !colorLevel) return "";
    const out = this.drain(true) + this.closeInline() + SGR.reset();
    this.buf = "";
    return out;
  }

  private closeInline(): string {
    let s = "";
    if (this.code) s += SGR.fgReset();
    if (this.bold || this.line === "heading") s += SGR.normal();
    if (this.line === "heading" || this.line === "quote") s += SGR.fgReset() + SGR.noItalic();
    this.code = false;
    this.bold = false;
    return s;
  }

  private drain(final: boolean): string {
    let out = "";
    for (;;) {
      if (!this.buf) return out;
      if (this.lineStart) {
        const r = this.startLine(final);
        if (r === null) return out;
        out += r;
        continue;
      }
      const nl = this.buf.indexOf("\n");
      let seg = nl === -1 ? this.buf : this.buf.slice(0, nl);
      let hold = "";
      if (nl === -1 && !final && this.line !== "code" && seg.endsWith("*") && !seg.endsWith("**")) {
        hold = "*";
        seg = seg.slice(0, -1);
      }
      out += this.inline(seg);
      if (nl === -1) {
        this.buf = hold;
        if (hold && final) {
          out += hold;
          this.buf = "";
        }
        return out;
      }
      out += this.closeInline() + "\n";
      this.buf = this.buf.slice(nl + 1);
      this.lineStart = true;
      this.line = "text";
    }
  }

  /** Decide what kind of line starts here; null = need more text. */
  private startLine(final: boolean): string | null {
    const nl = this.buf.indexOf("\n");
    const head = nl === -1 ? this.buf : this.buf.slice(0, nl);
    const complete = nl !== -1 || final;
    const muted = fgCode(PALETTE.faint);
    const consume = (n: number): void => {
      this.buf = this.buf.slice(n);
    };
    if (this.inFence) {
      if (/^\s{0,3}```/.test(head)) {
        if (!complete) return null;
        consume(nl === -1 ? head.length : nl + 1);
        this.inFence = false;
        return `${muted}╰───${SGR.fgReset()}\n`;
      }
      if (!complete && /^\s{0,3}`{0,2}$/.test(head)) return null;
      this.lineStart = false;
      this.line = "code";
      return `${muted}│${SGR.fgReset()} ${fgCode(PALETTE.code)}`;
    }
    // Could still turn into a marker: wait for a few more characters.
    if (!complete && head.length < 8 && /^\s{0,3}(?:`{1,3}\S*|#{1,6} *|[-*+_]{1,3} *|> ?|\d{1,3}\.? *)$/.test(head)) return null;
    let m: RegExpExecArray | null;
    if ((m = /^\s{0,3}```(\S*)/.exec(head))) {
      if (!complete) return null;
      consume(nl === -1 ? head.length : nl + 1);
      this.inFence = true;
      return `${muted}╭─${m[1] ? ` ${m[1]} ` : ""}${"─".repeat(3)}${SGR.fgReset()}\n`;
    }
    if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(head) && complete) {
      consume(nl === -1 ? head.length : nl + 1);
      return `${muted}${"─".repeat(40)}${SGR.fgReset()}\n`;
    }
    this.lineStart = false;
    if ((m = /^(#{1,6}) +/.exec(head))) {
      consume(m[0].length);
      this.line = "heading";
      const level = m[1]?.length ?? 1;
      return `${fgCode(this.accent)}${SGR.bold()}${level <= 2 ? "▍ " : ""}`;
    }
    if ((m = /^(\s*)[-*+] +(?=\S)/.exec(head))) {
      consume(m[0].length);
      return `${m[1] ?? ""}${fgCode(this.accent)}•${SGR.fgReset()} `;
    }
    if ((m = /^(\s*)(\d{1,3})\. +/.exec(head))) {
      consume(m[0].length);
      return `${m[1] ?? ""}${fgCode(this.accent)}${m[2] ?? ""}.${SGR.fgReset()} `;
    }
    if ((m = /^\s{0,3}> ?/.exec(head))) {
      consume(m[0].length);
      this.line = "quote";
      return `${muted}│${SGR.fgReset()} ${fgCode(PALETTE.muted)}${SGR.italic()}`;
    }
    this.line = "text";
    return "";
  }

  private inline(seg: string): string {
    if (this.line === "code") return seg;
    let out = "";
    let i = 0;
    while (i < seg.length) {
      const ch = seg.charAt(i);
      if (ch === "`") {
        this.code = !this.code;
        out += this.code ? fgCode(PALETTE.code) : this.line === "heading" ? fgCode(this.accent) : this.line === "quote" ? fgCode(PALETTE.muted) : SGR.fgReset();
        i++;
        continue;
      }
      if (!this.code && ch === "*" && seg[i + 1] === "*") {
        this.bold = !this.bold;
        out += this.bold ? SGR.bold() : this.line === "heading" ? "" : SGR.normal();
        i += 2;
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  }
}

/** Dim gutter for DeepSeek's reasoning. */
export function reasoningGutter(): string {
  return t.faint("┊ ");
}
