import pc from "picocolors";
import type { Head } from "../core/transcript.js";

/**
 * Colours and small drawing helpers. Truecolor when the terminal says so
 * (COLORTERM), xterm-256 otherwise, plain 16 colours as a last resort, and no
 * colour at all under NO_COLOR or when output isn't a terminal (picocolors decides).
 */

export type ColorLevel = 0 | 1 | 2 | 3;

function detectLevel(env = process.env): ColorLevel {
  if (!pc.isColorSupported) return 0;
  const ct = (env.COLORTERM ?? "").toLowerCase();
  if (ct === "truecolor" || ct === "24bit") return 3;
  const term = (env.TERM ?? "").toLowerCase();
  if (env.WT_SESSION || term.includes("256") || term.includes("kitty") || term.includes("ghostty") || env.TERM_PROGRAM === "iTerm.app" || env.TERM_PROGRAM === "vscode") return env.WT_SESSION || env.TERM_PROGRAM === "iTerm.app" || env.TERM_PROGRAM === "vscode" ? 3 : 2;
  return 1;
}

export let colorLevel: ColorLevel = detectLevel();

/** For tests. */
export function setColorLevel(l: ColorLevel): void {
  colorLevel = l;
}

type Rgb = [number, number, number];

function hexRgb(hex: string): Rgb {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function to256([r, g, b]: Rgb): number {
  if (r === g && g === b) {
    if (r < 8) return 16;
    if (r > 248) return 231;
    return Math.round(((r - 8) / 247) * 24) + 232;
  }
  const q = (c: number): number => Math.round((c / 255) * 5);
  return 16 + 36 * q(r) + 6 * q(g) + q(b);
}

/** Nearest of the basic 8 colours, for 16-colour terminals. */
function to16([r, g, b]: Rgb): number {
  const bright = Math.max(r, g, b) > 200 ? 60 : 0;
  const bit = (c: number): number => (c > 110 ? 1 : 0);
  return 30 + (bit(r) | (bit(g) << 1) | (bit(b) << 2)) + bright;
}

export function fgCode(hex: string): string {
  const rgb = hexRgb(hex);
  if (colorLevel === 3) return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  if (colorLevel === 2) return `\x1b[38;5;${to256(rgb)}m`;
  if (colorLevel === 1) return `\x1b[${to16(rgb)}m`;
  return "";
}

export function bgCode(hex: string): string {
  const rgb = hexRgb(hex);
  if (colorLevel === 3) return `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  if (colorLevel === 2) return `\x1b[48;5;${to256(rgb)}m`;
  if (colorLevel === 1) return `\x1b[${to16(rgb) + 10}m`;
  return "";
}

export const fg =
  (hex: string) =>
  (s: string): string =>
    colorLevel ? `${fgCode(hex)}${s}\x1b[39m` : s;

export const bg =
  (hex: string) =>
  (s: string): string =>
    colorLevel ? `${bgCode(hex)}${s}\x1b[49m` : s;

export const SGR = {
  bold: (): string => (colorLevel ? "\x1b[1m" : ""),
  dim: (): string => (colorLevel ? "\x1b[2m" : ""),
  italic: (): string => (colorLevel ? "\x1b[3m" : ""),
  normal: (): string => (colorLevel ? "\x1b[22m" : ""),
  noItalic: (): string => (colorLevel ? "\x1b[23m" : ""),
  fgReset: (): string => (colorLevel ? "\x1b[39m" : ""),
  reset: (): string => (colorLevel ? "\x1b[0m" : ""),
};

export const PALETTE = {
  deepseek: "#5B7BFF",
  claude: "#E08A62",
  codex: "#19C39A",
  ollama: "#C792EA",
  ink: "#E6E9F2",
  muted: "#8A90A6",
  faint: "#4A5068",
  panel: "#1C2030",
  gold: "#F2C14E",
  red: "#F2617A",
  green: "#5BD69A",
  code: "#C5A3FF",
} as const;

export const HEAD_COLOR: Record<Head, string> = { deepseek: PALETTE.deepseek, claude: PALETTE.claude, codex: PALETTE.codex, ollama: PALETTE.ollama };
export const HEAD_NAME: Record<Head, string> = { deepseek: "DeepSeek", claude: "Claude Code", codex: "Codex", ollama: "Ollama" };
export const HEAD_GLYPH: Record<Head, string> = { deepseek: "◆", claude: "✶", codex: "◎", ollama: "◈" };

export const t = {
  ink: fg(PALETTE.ink),
  muted: fg(PALETTE.muted),
  faint: fg(PALETTE.faint),
  gold: fg(PALETTE.gold),
  red: fg(PALETTE.red),
  green: fg(PALETTE.green),
  code: fg(PALETTE.code),
  bold: (s: string): string => (colorLevel ? `\x1b[1m${s}\x1b[22m` : s),
  dim: (s: string): string => (colorLevel ? `\x1b[2m${s}\x1b[22m` : s),
  italic: (s: string): string => (colorLevel ? `\x1b[3m${s}\x1b[23m` : s),
  head: (h: Head, s: string): string => fg(HEAD_COLOR[h])(s),
};

/** A solid pill: " ◆ DEEPSEEK ". */
export function badge(h: Head, label = HEAD_NAME[h].toUpperCase()): string {
  const text = ` ${HEAD_GLYPH[h]} ${label} `;
  if (!colorLevel) return `[${HEAD_GLYPH[h]} ${label}]`;
  const white = colorLevel === 3 ? "\x1b[38;2;255;255;255m" : "\x1b[97m";
  return `${bgCode(HEAD_COLOR[h])}${white}\x1b[1m${text}\x1b[22m\x1b[39m\x1b[49m`;
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_RE = new RegExp(`${ESC}\\[[0-9;?<>=]*[ -/]*[@-~]|${ESC}[78]|${ESC}\\][^${BEL}]*${BEL}`, "g");

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

/** Display width: wide (CJK, most emoji) characters count two columns. */
export function width(s: string): number {
  let w = 0;
  for (const ch of stripAnsi(s)) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0 || (c >= 0x300 && c <= 0x36f) || c === 0x200d || (c >= 0xfe00 && c <= 0xfe0f)) continue;
    const wide = (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

/** Pad (or cut) to a display width. */
export function fit(s: string, w: number): string {
  const cur = width(s);
  if (cur <= w) return s + " ".repeat(w - cur);
  let out = "";
  let n = 0;
  for (const ch of stripAnsi(s)) {
    const cw = width(ch);
    if (n + cw > w - 1) break;
    out += ch;
    n += cw;
  }
  return out + "…" + " ".repeat(Math.max(0, w - n - 1));
}

function lerp(a: Rgb, b: Rgb, f: number): Rgb {
  return [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)];
}

const toHex = (c: Rgb): string => "#" + c.map((x) => x.toString(16).padStart(2, "0")).join("");

/** Colour each column of a multi-line block along a left-to-right gradient through `stops`. */
export function gradient(lines: string[], stops: string[]): string[] {
  if (!colorLevel || stops.length === 0) return lines;
  const cols = Math.max(1, ...lines.map((l) => Array.from(l).length));
  const rgb = stops.map(hexRgb);
  const at = (x: number): string => {
    if (rgb.length === 1) return toHex(rgb[0] ?? [255, 255, 255]);
    const pos = (x / Math.max(1, cols - 1)) * (rgb.length - 1);
    const i = Math.min(rgb.length - 2, Math.floor(pos));
    return toHex(lerp(rgb[i] ?? [0, 0, 0], rgb[i + 1] ?? [0, 0, 0], pos - i));
  };
  return lines.map((l) =>
    Array.from(l)
      .map((ch, x) => (ch === " " ? ch : `${fgCode(at(x))}${ch}`))
      .join("")
      .concat("\x1b[39m"),
  );
}

/** A rounded box around lines. */
export function box(lines: string[], opts: { title?: string; color?: string; width?: number } = {}): string[] {
  // A given width is exact (long lines are cut); otherwise the box fits its widest line.
  const inner = opts.width ? Math.max(4, opts.width - 4) : Math.max(...lines.map(width), opts.title ? width(opts.title) + 2 : 0);
  const c = fg(opts.color ?? PALETTE.faint);
  const title = opts.title ? ` ${opts.title} ` : "";
  const top = c("╭─") + (title ? t.bold(title) : "") + c("─".repeat(Math.max(0, inner + 1 - width(title))) + "╮");
  const body = lines.map((l) => `${c("│")} ${fit(l, inner)} ${c("│")}`);
  return [top, ...body, c("╰" + "─".repeat(inner + 2) + "╯")];
}

/** A horizontal meter: "█████░░░░░". */
export function meter(frac: number, w: number, color: string = PALETTE.deepseek): string {
  const f = Math.max(0, Math.min(1, Number.isFinite(frac) ? frac : 0));
  const full = Math.round(f * w);
  return fg(color)("█".repeat(full)) + t.faint("░".repeat(w - full));
}

export function columns(): number {
  return process.stdout.columns > 0 ? process.stdout.columns : 80;
}
