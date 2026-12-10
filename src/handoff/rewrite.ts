import type { Head } from "../core/transcript.js";

/**
 * Neutralize lines where a model names itself, so carried-over text never
 * tells the other head "I'm Claude" or "As DeepSeek, I...". Only applied to
 * assistant-authored text being carried to the other head; the user's own
 * words and live answers are never rewritten.
 */

const NAMES: Record<Head, string> = {
  deepseek: String.raw`DeepSeek(?:[- ]?(?:Chat|Coder|V\d(?:\.\d+)?|R\d))*`,
  claude: String.raw`Claude(?:[- ]?(?:Code|Opus|Sonnet|Haiku|Fable|\d(?:\.\d+)?))*`,
};

const MAKERS: Record<Head, string> = {
  deepseek: String.raw`DeepSeek(?:[- ]AI)?|深度求索`,
  claude: String.raw`Anthropic`,
};

type Rule = [RegExp, (match: string, ...groups: string[]) => string];

function rules(author: Head): Rule[] {
  const name = NAMES[author];
  const maker = MAKERS[author];
  return [
    // "As DeepSeek, I think…" / "As an AI called Claude, my view…" → "I think…" / "My view…"
    [
      new RegExp(String.raw`\b[Aa]s (?:an AI (?:assistant |model )?(?:called |named )?)?${name}\s*,\s*(\S)`, "g"),
      (_m, next = "") => next.toUpperCase(),
    ],
    // "I'm Claude, an AI assistant made by Anthropic" → "I'm your assistant"
    [
      new RegExp(
        String.raw`\bI(?:'m|’m| am) ${name}\b(?:\s*,\s*(?:an? )?(?:AI |large language )?(?:assistant|model)(?: (?:made|created|built|developed|trained) by (?:${maker}))?)?`,
        "g",
      ),
      () => "I'm your assistant",
    ],
    // "My name is DeepSeek" → "I'm your assistant"
    [new RegExp(String.raw`\b[Mm]y name is ${name}\b`, "g"), () => "I'm your assistant"],
    // "an AI assistant developed by Anthropic" → "an AI assistant"
    [
      new RegExp(String.raw`\b(an? )(?:AI |large language )?(assistant|model) (?:made|created|built|developed|trained) by (?:${maker})\b`, "g"),
      (_m, art = "", noun = "") => `${art}AI ${noun}`,
    ],
    // "Claude here!" at the start of a line
    [new RegExp(String.raw`(^|\n)[ \t]*${name} here[!:,.]?[ \t]*`, "g"), (_m, pre = "") => pre],
    // "I, Claude, would…" → "I would…"
    [new RegExp(String.raw`\bI, ${name}, `, "g"), () => "I "],
    // "…, as DeepSeek, I can't…" → "…, I can't…"
    [new RegExp(String.raw`,? as ${name},? (?=I\b)`, "g"), () => ", "],
  ];
}

export function rewriteSelfReferences(text: string, author: Head): string {
  let out = text;
  for (const [re, rep] of rules(author)) out = out.replace(re, rep);
  return out;
}
