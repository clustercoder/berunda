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
  codex: String.raw`(?:OpenAI )?(?:Codex(?: CLI)?|ChatGPT|GPT-?\d+(?:\.\d+)?(?:-[a-z]+)*)`,
  // A local model can be any family, including one that says it's DeepSeek.
  ollama: String.raw`(?:Llama|Qwen|Mistral|Mixtral|Gemma|Phi|Granite|OLMo|Falcon|Hermes|Vicuna|Command[- ]R|DeepSeek|Ollama)(?:[- ]?[A-Za-z]*\d[\w.]*)*`,
};

const MAKERS: Record<Head, string> = {
  deepseek: String.raw`DeepSeek(?:[- ]AI)?|深度求索`,
  claude: String.raw`Anthropic`,
  codex: String.raw`OpenAI`,
  ollama: String.raw`Meta(?: AI)?|Alibaba(?: Cloud)?|Mistral AI|Google(?: DeepMind)?|Microsoft|IBM|Nous Research|DeepSeek(?:[- ]AI)?|Ollama`,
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

/** Product names that appear in tool signatures and sign-offs. */
const PRODUCTS = String.raw`(?:Claude(?: Code)?|Anthropic|Codex(?: CLI)?|ChatGPT|OpenAI|GPT-?\d[\w.-]*|DeepSeek|Ollama)`;

const SIGNATURE_LINES: RegExp[] = [
  // "🤖 Generated with [Claude Code](https://claude.com/claude-code)"
  new RegExp(String.raw`^[ \t]*(?:🤖[ \t]*)?(?:Generated|Written|Created|Made) (?:with|by|using) \[?${PRODUCTS}\b[^\n]*$`, "gim"),
  // "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  new RegExp(String.raw`^[ \t]*Co-Authored-By:[^\n]*(?:${PRODUCTS}|noreply@anthropic\.com|openai\.com)[^\n]*$`, "gim"),
  // A bare sign-off line: "— Claude" / "-- Codex"
  new RegExp(String.raw`^[ \t]*(?:—|–|--?)[ \t]*${PRODUCTS}[ \t]*$`, "gim"),
  // The chat page's own disclaimers, if they were ever copied along with a reply.
  /^[ \t]*(?:本回答由\s*AI\s*生成[^\n]*|AI-generated,? for reference only\.?)[ \t]*$/gim,
];

/**
 * Drop tool signatures and sign-offs ("Generated with …", AI co-author
 * trailers, "— Claude") from carried-over text, outside code blocks, so a
 * reply reads the same whichever head wrote it.
 */
export function stripSignatures(text: string): string {
  const parts = text.split(/(^```[^\n]*\n[\s\S]*?^```[ \t]*$)/m);
  const out = parts.map((part, i) => {
    if (i % 2 === 1) return part; // a fenced code block: left as it is
    let p = part;
    for (const re of SIGNATURE_LINES) p = p.replace(re, "");
    return p;
  });
  return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}
