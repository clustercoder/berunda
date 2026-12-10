/** Text utilities for the handoff pipeline: stripping, code blocks, compaction. */

const FENCE_RE = /(^|\n)([ \t]*)(```+|~~~+)([^\n]*)\n([\s\S]*?)\n\2\3[ \t]*(?=\n|$)/g;

export interface CodeBlock {
  start: number;
  end: number;
  lang: string;
  body: string;
  lines: number;
}

export function findCodeBlocks(text: string): CodeBlock[] {
  const out: CodeBlock[] = [];
  for (const m of text.matchAll(FENCE_RE)) {
    const pre = m[1] ?? "";
    const start = (m.index ?? 0) + pre.length;
    const body = m[5] ?? "";
    out.push({ start, end: start + m[0].length - pre.length, lang: (m[4] ?? "").trim(), body, lines: body.split("\n").length });
  }
  return out;
}

export function normalizeCode(body: string): string {
  return body
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trim();
}

const BOILERPLATE = [
  /^(?:I )?hope (?:this|that) helps[.!]?(?: .{0,60})?$/i,
  /^let me know if (?:you have any (?:other |more |further )?questions|you(?:'d| would) like|you need|there(?:'s| is) anything)[^\n]{0,80}$/i,
  /^(?:is there )?anything else (?:I can help (?:you )?with|you(?:'d| would) like)[^\n]{0,40}\??$/i,
  /^feel free to (?:ask|reach out|let me know)[^\n]{0,80}$/i,
  /^happy (?:coding|to help)[.!]?.{0,30}$/i,
];

/**
 * Remove reasoning, citation markers, trailing sign-off boilerplate and excess
 * blank lines. Returns "" for a turn with nothing left.
 */
export function stripText(text: string): string {
  let out = text.replace(/\r\n/g, "\n");
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, "");
  out = out.replace(/<thinking>[\s\S]*?<\/thinking>/gi, "");
  out = out.replace(/\[citation:\d+\]/g, "");
  out = out.replace(/[ \t]+$/gm, "");
  // Drop trailing boilerplate paragraphs (only at the end, never mid-text).
  for (;;) {
    const trimmed = out.trimEnd();
    const idx = trimmed.lastIndexOf("\n\n");
    const lastPara = (idx === -1 ? trimmed : trimmed.slice(idx + 2)).trim();
    if (!lastPara || lastPara.includes("\n") || !BOILERPLATE.some((re) => re.test(lastPara))) {
      out = trimmed;
      break;
    }
    if (idx === -1) {
      out = "";
      break;
    }
    out = trimmed.slice(0, idx);
  }
  out = out.replace(/\n{3,}/g, "\n\n");
  return out.trim();
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd() + " …";
}

function firstSentence(p: string, max: number): string {
  const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(p);
  return truncate(m ? m[0] : p, max);
}

/**
 * Trim an older turn to its substance: headings and list items stay (shortened),
 * the first paragraph stays, later paragraphs keep their first sentence, and
 * long code blocks keep only their first lines.
 */
export function compactText(text: string, opts: { codeKeepLines?: number; maxChars?: number } = {}): string {
  const codeKeep = opts.codeKeepLines ?? 4;
  const maxChars = opts.maxChars ?? 1200;
  if (text.length <= 280) return text;
  // Protect code blocks first.
  const blocks = findCodeBlocks(text);
  const placeholders: string[] = [];
  let work = "";
  let last = 0;
  for (const b of blocks) {
    work += text.slice(last, b.start);
    const bodyLines = b.body.split("\n");
    const kept =
      bodyLines.length > codeKeep + 1
        ? `${bodyLines.slice(0, codeKeep).join("\n")}\n… (${bodyLines.length - codeKeep} more lines)`
        : b.body;
    placeholders.push("```" + b.lang + "\n" + kept + "\n```");
    work += `\uE000${placeholders.length - 1}\uE000`;
    last = b.end;
  }
  work += text.slice(last);

  const paras = work.split(/\n{2,}/);
  const out: string[] = [];
  let firstProse = true;
  for (const para of paras) {
    const p = para.trim();
    if (!p) continue;
    if (/^\uE000\d+\uE000$/.test(p)) {
      out.push(p);
      continue;
    }
    const lines = p.split("\n");
    if (lines.every((l) => /^\s*(?:#{1,6} |[-*+] |\d+[.)] |\|)/.test(l) || /^\uE000\d+\uE000$/.test(l.trim()))) {
      out.push(lines.map((l) => truncate(l, 160)).join("\n"));
      continue;
    }
    if (firstProse) {
      out.push(truncate(p, 500));
      firstProse = false;
    } else {
      out.push(firstSentence(p.replace(/\n/g, " "), 220));
    }
  }
  let result = out.join("\n\n");
  result = result.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => placeholders[Number(i)] ?? "");
  if (result.length > maxChars) {
    // Still long: keep the head of it, but never cut a code fence in half.
    let cut = truncate(result, maxChars);
    const fences = cut.match(/```/g)?.length ?? 0;
    if (fences % 2 === 1) cut += "\n```";
    result = cut;
  }
  return result;
}
