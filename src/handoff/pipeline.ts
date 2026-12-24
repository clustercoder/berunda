import type { Config } from "../core/config.js";
import { estimateTokens, formatTokens } from "../core/tokens.js";
import { carriesTo, type ActionInfo, type Head, type Turn } from "../core/transcript.js";
import { actionNote, mergeReads, type Voice } from "./actions.js";
import { rewriteSelfReferences, stripSignatures } from "./rewrite.js";
import { compactText, findCodeBlocks, normalizeCode, stripText } from "./text.js";

export type ItemKind = "user" | "assistant" | "action";

export interface Item {
  kind: ItemKind;
  /** Transcript turn ids folded into this item. */
  ids: number[];
  text: string;
  author?: Head;
}

export type Tier = "verbatim" | "compact" | "summary";

export interface HandoffPlan {
  target: Head;
  source: Head;
  /** Every delta turn id, including ones stripped to nothing: all get marked seen on delivery. */
  deltaIds: number[];
  full: Item[];
  fullTokens: number;
  compact: Item[];
  compactTokens: number;
  tier: Tier;
  /** For the summary tier: items kept word for word after the summary. */
  keep: Item[];
  /** For the summary tier: items the source model will summarize. */
  summarized: Item[];
  needsPreview: boolean;
}

/** Heads that can write a first-person summary of the delta (Codex has no forked sessions). */
const SUMMARY_SOURCES: readonly Head[] = ["deepseek", "claude"];

/**
 * How a fallback answer reaches the head that declined the request: as the
 * user's own note, never as that head's words.
 */
export const ASIDE_INTRO = "For that request I got this answer separately, so you have it for context:";

/** Heads that take history as real messages in their own voice ("I edited"). */
const OWN_VOICE: readonly Head[] = ["claude", "ollama"];

/** The default author of carried-over assistant text when a turn names none. */
export function otherHead(h: Head): Head {
  return h === "deepseek" ? "claude" : "deepseek";
}

/**
 * The head whose words make up most of a delta: it writes the summary when a
 * delta is too big to carry. Only DeepSeek and Claude can summarize.
 */
export function summarySource(delta: readonly Turn[], target: Head): Head | null {
  const tally = new Map<Head, number>();
  for (const t of delta) {
    if (t.role !== "assistant" || !t.head || t.head === target) continue;
    tally.set(t.head, (tally.get(t.head) ?? 0) + t.tokens);
  }
  const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1]).map(([h]) => h);
  const best = ranked[0] ?? otherHead(target);
  if (SUMMARY_SOURCES.includes(best) && best !== target) return best;
  return SUMMARY_SOURCES.find((h) => h !== target && ranked.includes(h)) ?? null;
}

/** Step 1: every turn the target head hasn't seen and may be shown. */
export function selectDelta(turns: readonly Turn[], target: Head): Turn[] {
  return turns.filter((t) => !t.seen_by.includes(target) && carriesTo(t, target));
}

const ITEM_OVERHEAD_TOKENS = 4;

export function itemsTokens(items: readonly Item[]): number {
  let n = 0;
  for (const it of items) n += estimateTokens(it.text) + ITEM_OVERHEAD_TOKENS;
  return n;
}

/** Steps 2–4: strip, rewrite self-references, convert actions. */
export function processDelta(delta: readonly Turn[], target: Head, cfg: Config): Item[] {
  // Claude and Ollama get history as their own messages ("I edited"); the others get a recap addressed to them ("You edited").
  const voice: Voice = OWN_VOICE.includes(target) ? "i" : "you";
  const items: Item[] = [];
  let pendingActions: { id: number; action: ActionInfo; head: Head }[] = [];
  const flushActions = (): void => {
    // Reads merge only within one head's run of actions.
    let run: typeof pendingActions = [];
    const flushRun = (): void => {
      const head = run[0]?.head ?? "claude";
      for (const merged of mergeReads(run)) items.push({ kind: "action", ids: merged.ids, text: actionNote(merged.action, voice), author: head });
      run = [];
    };
    for (const a of pendingActions) {
      if (run.length && run[0]?.head !== a.head) flushRun();
      run.push(a);
    }
    flushRun();
    pendingActions = [];
  };
  for (const t of delta) {
    if (t.role === "action") {
      if (t.action) pendingActions.push({ id: t.id, action: t.action, head: t.head ?? "claude" });
      continue;
    }
    flushActions();
    if (t.role === "user") {
      const text = t.text.replace(/\r\n/g, "\n").trim();
      if (text) items.push({ kind: "user", ids: [t.id], text });
      continue;
    }
    let text = stripText(t.text);
    const author = t.head ?? otherHead(target);
    if (author !== target) {
      if (cfg.handoff.rewrite_self_references) text = rewriteSelfReferences(text, author);
      if (cfg.handoff.strip_signatures) text = stripSignatures(text);
    }
    if (!text) continue;
    if (t.aside?.includes(target)) {
      items.push({ kind: "user", ids: [t.id], text: `${ASIDE_INTRO}\n\n${text}` });
      continue;
    }
    const prev = items.at(-1);
    if (prev && prev.kind === "assistant" && prev.author === author) {
      prev.text += "\n\n" + text;
      prev.ids.push(t.id);
    } else {
      items.push({ kind: "assistant", ids: [t.id], text, author });
    }
  }
  flushActions();
  return items;
}

/**
 * Step 5: a long code block the target already holds (or that appears earlier
 * in this same delta) becomes a short reference.
 */
export function dedupeCode(items: Item[], alreadySeen: readonly Turn[], minLines: number): Item[] {
  const known = new Map<string, { turn: number; first: string }>();
  const remember = (text: string, turn: number): void => {
    for (const b of findCodeBlocks(text)) {
      if (b.lines < minLines) continue;
      const key = normalizeCode(b.body);
      if (!known.has(key)) known.set(key, { turn, first: key.split("\n")[0] ?? "" });
    }
  };
  for (const t of alreadySeen) remember(t.text, t.id);
  return items.map((it) => {
    if (it.kind === "action") return it;
    const blocks = findCodeBlocks(it.text);
    if (blocks.length === 0) return it;
    let out = "";
    let last = 0;
    for (const b of blocks) {
      out += it.text.slice(last, b.start);
      const key = normalizeCode(b.body);
      const hit = b.lines >= minLines ? known.get(key) : undefined;
      if (hit) {
        const first = hit.first.length > 60 ? hit.first.slice(0, 57) + "..." : hit.first;
        out += `[same as the code in turn ${hit.turn}, starting \`${first.replace(/`/g, "'")}\`]`;
      } else {
        out += it.text.slice(b.start, b.end);
      }
      last = b.end;
    }
    out += it.text.slice(last);
    remember(it.text, it.ids[0] ?? 0);
    return { ...it, text: out };
  });
}

/** Local compaction: older items trimmed to their substance, latest kept word for word. */
export function compactItems(items: readonly Item[], keepLast: number): Item[] {
  const cut = Math.max(0, items.length - keepLast);
  return items.map((it, i) => (i < cut && it.kind !== "action" ? { ...it, text: compactText(it.text) } : it));
}

/** Steps 1–6: build the full plan for a switch to `target`. */
export function planHandoff(turns: readonly Turn[], target: Head, cfg: Config): HandoffPlan {
  const delta = selectDelta(turns, target);
  const seen = turns.filter((t) => t.seen_by.includes(target));
  const full = dedupeCode(processDelta(delta, target, cfg), seen, cfg.handoff.dedupe_min_lines);
  const fullTokens = itemsTokens(full);
  const h = cfg.handoff;
  let tier: Tier = "verbatim";
  let compact = full;
  let compactTokens = fullTokens;
  let keep: Item[] = [];
  let summarized: Item[] = [];
  const source = summarySource(delta, target);
  if (fullTokens > h.verbatim_max_tokens) {
    compact = compactItems(full, h.keep_last_turns);
    compactTokens = itemsTokens(compact);
    // Without a head able to summarize, an oversized delta still goes compacted.
    tier = compactTokens <= h.local_compact_max_tokens || source === null ? "compact" : "summary";
    if (tier === "summary") {
      const cut = Math.max(0, full.length - h.keep_last_turns);
      summarized = full.slice(0, cut);
      keep = full.slice(cut);
    }
  }
  return {
    target,
    source: source ?? otherHead(target),
    deltaIds: delta.map((t) => t.id),
    full,
    fullTokens,
    compact,
    compactTokens,
    tier,
    keep,
    summarized,
    needsPreview: fullTokens >= h.preview_min_tokens,
  };
}

/**
 * For the summary tier: the source model's first-person summary replaces the
 * older items. For Claude the first user message stays in front so the
 * injected history still alternates user/assistant.
 */
export function withSummary(plan: HandoffPlan, summary: string): Item[] {
  const s: Item = { kind: "assistant", ids: plan.summarized.flatMap((i) => i.ids), text: stripText(summary), author: plan.source };
  const out: Item[] = [];
  if (plan.target === "claude") {
    const firstUser = plan.summarized.find((i) => i.kind === "user");
    if (firstUser) out.push({ ...firstUser, text: compactText(firstUser.text) });
  }
  out.push(s, ...plan.keep);
  return out;
}

export function previewLine(plan: HandoffPlan): string {
  const arrow = `handoff → ${plan.target}`;
  switch (plan.tier) {
    case "verbatim":
      return `${arrow}: ~${formatTokens(plan.fullTokens)} tokens`;
    case "compact":
      return `${arrow}: ~${formatTokens(plan.compactTokens)} tokens (compacted from ${formatTokens(plan.fullTokens)})`;
    case "summary":
      return `${arrow}: ~${formatTokens(plan.fullTokens)} tokens in full; compact = ${plan.source} summary + last ${plan.keep.length} turns (one extra ${plan.source} message)`;
  }
}

export const SUMMARY_REQUEST =
  "Before we go on, write a compact first-person summary of our conversation so far, for your own reference: " +
  'what we set out to do, what we decided, what you changed or ran and the results, and what is still open (for example "we decided X, I changed Y, Z still fails"). ' +
  "Keep names, file paths, numbers and code identifiers exact. No preamble, no closing remarks, at most 400 words.";
