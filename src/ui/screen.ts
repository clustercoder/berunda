import type { Head } from "../core/transcript.js";
import { HEAD_COLOR, HEAD_GLYPH, PALETTE, badge, bgCode, colorLevel, columns, fg, fit, gradient, t, width } from "./theme.js";

/**
 * The pinned header bar: row 1 of the terminal stays put (a scroll region
 * covers the rows below it). Left: the BERUNDA mark and project. Right corner:
 * the active head's badge, which is also how an automatic switch shows itself.
 *
 * Off when output isn't a terminal or `ui.header = false`; then `transition`
 * prints a one-line marker instead.
 */
export class Screen {
  private head: Head = "deepseek";
  private note = "";
  private info = "";
  private frame: string | null = null;
  private anim: NodeJS.Timeout | null = null;
  private active = false;
  private readonly onResize = (): void => {
    if (!this.active) return;
    this.region();
    this.draw();
  };

  constructor(
    readonly enabled: boolean,
    private readonly project: string,
  ) {}

  private rows(): number {
    return process.stdout.rows > 2 ? process.stdout.rows : 24;
  }

  private write(s: string): void {
    process.stdout.write(s);
  }

  /** Set the scroll region below the header, keeping the cursor where it was. */
  private region(): void {
    this.write(`\x1b7\x1b[2;${this.rows()}r\x1b8`);
  }

  /** Clear the screen and pin the header. */
  start(): void {
    if (!this.enabled) return;
    this.active = true;
    this.write("\x1b[H\x1b[2J");
    this.region();
    this.write("\x1b[2;1H");
    this.draw();
    process.stdout.on("resize", this.onResize);
  }

  /** Give the whole screen back (before claude or codex takes over the terminal). */
  suspend(): void {
    if (!this.enabled || !this.active) return;
    this.active = false;
    this.stopAnim();
    this.write(`\x1b[r\x1b[H\x1b[2J`);
  }

  /** Take the screen again after a head program exits. */
  resume(): void {
    if (!this.enabled) return;
    this.start();
  }

  /** Leave the terminal as it was found. */
  stop(): void {
    if (!this.enabled) return;
    this.stopAnim();
    process.stdout.off("resize", this.onResize);
    if (this.active) this.write(`\x1b[r\x1b[${this.rows()};1H\n`);
    this.active = false;
  }

  setInfo(info: string): void {
    this.info = info;
    this.draw();
  }

  setHead(h: Head, note = ""): void {
    this.head = h;
    this.note = note;
    this.draw();
  }

  get current(): Head {
    return this.head;
  }

  private stopAnim(): void {
    if (this.anim) clearInterval(this.anim);
    this.anim = null;
    this.frame = null;
  }

  /**
   * Animate the corner badge from one head to another. This is the only sign
   * of an automatic switch.
   */
  transition(from: Head, to: Head, note: string): void {
    if (!this.enabled) {
      process.stdout.write(t.muted(`[${HEAD_GLYPH[from]} ${from} → ${HEAD_GLYPH[to]} ${to}]`) + "\n");
      this.head = to;
      this.note = note;
      return;
    }
    this.stopAnim();
    const frames = [
      badge(from),
      `${badge(from)} ${fg(HEAD_COLOR[to])("━▶")}`,
      `${badge(from)} ${fg(HEAD_COLOR[to])("━━━▶")}`,
      `${t.faint(`${HEAD_GLYPH[from]} ${from}`)} ${fg(HEAD_COLOR[to])("━━━▶")} ${badge(to)}`,
      `${t.faint(`${HEAD_GLYPH[from]} ${from}`)} ${fg(HEAD_COLOR[to])("━━━▶")} ${badge(to)}`,
      `${t.faint(`${HEAD_GLYPH[from]} ${from}`)} ${fg(HEAD_COLOR[to])("━━━▶")} ${badge(to)}`,
    ];
    let i = 0;
    this.frame = frames[0] ?? null;
    this.draw();
    this.anim = setInterval(() => {
      i++;
      if (i >= frames.length) {
        this.stopAnim();
        this.head = to;
        this.note = note;
        this.draw();
        return;
      }
      this.frame = frames[i] ?? null;
      this.draw();
    }, 220);
    this.anim.unref();
  }

  /** Redraw row 1 without moving the cursor. */
  draw(): void {
    if (!this.enabled || !this.active) return;
    const cols = columns();
    const mark = gradient(["◆✶◎◈ BERUNDA"], [PALETTE.deepseek, PALETTE.codex, PALETTE.claude, PALETTE.ollama])[0] ?? "BERUNDA";
    const left = ` ${t.bold(mark)} ${t.muted("·")} ${t.ink(this.project)}${this.info ? ` ${t.muted("·")} ${t.muted(this.info)}` : ""}`;
    const right = (this.frame ?? `${this.note ? `${t.muted(this.note)} ` : ""}${badge(this.head)}`) + " ";
    const room = Math.max(0, cols - width(right));
    const line = fit(left, room) + right;
    const panel = colorLevel ? bgCode(PALETTE.panel) : "";
    this.write(`\x1b7\x1b[1;1H${panel}\x1b[2K${line}${colorLevel ? "\x1b[49m" : ""}\x1b8`);
  }
}
