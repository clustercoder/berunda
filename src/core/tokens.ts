/**
 * Cheap, deterministic token estimate. Neither provider exposes a tokenizer
 * to us, and budgeting only needs to be roughly right: about four characters
 * per token for Latin text, about one token per CJK character.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af)) cjk++;
  }
  const rest = text.length - cjk;
  return Math.ceil(rest / 4) + cjk;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(1)}k`;
}
