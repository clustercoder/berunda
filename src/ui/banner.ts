import { HEAD_GLYPH, PALETTE, columns, gradient, t, fg } from "./theme.js";

/** Block letters (ANSI Shadow style), six rows each. */
const LETTERS: Record<string, string[]> = {
  B: ["██████╗ ", "██╔══██╗", "██████╔╝", "██╔══██╗", "██████╔╝", "╚═════╝ "],
  E: ["███████╗", "██╔════╝", "█████╗  ", "██╔══╝  ", "███████╗", "╚══════╝"],
  R: ["██████╗ ", "██╔══██╗", "██████╔╝", "██╔══██╗", "██║  ██║", "╚═╝  ╚═╝"],
  U: ["██╗   ██╗", "██║   ██║", "██║   ██║", "██║   ██║", "╚██████╔╝", " ╚═════╝ "],
  N: ["███╗   ██╗", "████╗  ██║", "██╔██╗ ██║", "██║╚██╗██║", "██║ ╚████║", "╚═╝  ╚═══╝"],
  D: ["██████╗ ", "██╔══██╗", "██║  ██║", "██║  ██║", "██████╔╝", "╚═════╝ "],
  A: [" █████╗ ", "██╔══██╗", "███████║", "██╔══██║", "██║  ██║", "╚═╝  ╚═╝"],
};

export function wordmark(word = "BERUNDA"): string[] {
  const rows = ["", "", "", "", "", ""];
  for (const ch of word) {
    const glyph = LETTERS[ch];
    if (!glyph) continue;
    for (let i = 0; i < 6; i++) rows[i] = (rows[i] ?? "") + (glyph[i] ?? "");
  }
  return rows;
}

/** The Gandaberunda: one body, two heads looking outward. */
export const BIRD = [
  "   _          _   ",
  " <(o)\\      /(o)> ",
  "    \\ \\____/ /    ",
  "     \\ ~~~~ /     ",
  "      \\____/      ",
  "      _/  \\_      ",
];

const STOPS = [PALETTE.deepseek, PALETTE.codex, PALETTE.claude];

/** The start-up banner, sized to the terminal. */
export function banner(version: string): string[] {
  const cols = columns();
  const word = wordmark();
  const wordW = Array.from(word[0] ?? "").length;
  let art: string[];
  if (cols >= wordW + (BIRD[0] ?? "").length + 4) {
    const bird = gradient(BIRD, [PALETTE.deepseek, PALETTE.claude]);
    const mark = gradient(word, STOPS);
    art = bird.map((b, i) => `${b}  ${mark[i] ?? ""}`);
  } else if (cols >= wordW + 2) {
    art = gradient(word, STOPS);
  } else {
    art = [t.bold(gradient(["B E R U N D A"], STOPS)[0] ?? "BERUNDA")];
  }
  const heads = `${fg(PALETTE.deepseek)(`${HEAD_GLYPH.deepseek} deepseek`)}  ${fg(PALETTE.claude)(`${HEAD_GLYPH.claude} claude`)}  ${fg(PALETTE.codex)(`${HEAD_GLYPH.codex} codex`)}  ${fg(PALETTE.ollama)(`${HEAD_GLYPH.ollama} ollama`)}`;
  const tag = `${t.muted("one conversation, four heads")}   ${heads}   ${t.faint(`v${version}`)}`;
  return ["", ...art.map((l) => ` ${l}`), "", `  ${tag}`, ""];
}
