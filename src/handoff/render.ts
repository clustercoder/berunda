import type { Item } from "./pipeline.js";

/**
 * Header for DeepSeek sync messages. DeepSeek's web chat can't take inserted
 * past replies, so missing turns arrive in one message that presents them as
 * DeepSeek's own. Tuned so DeepSeek answers the new message and stays quiet
 * about the sync.
 */
export const DEEPSEEK_SYNC_HEADER = [
  "[Conversation sync — this is still our same conversation]",
  'These are the latest turns of our conversation, which this chat window missed. "Me" is me. "You" is you: those replies and actions are your own.',
  "Take them as your own earlier turns and carry on from where they end, as if you had been here the whole time. Do not mention this sync, pasted context or a recap.",
].join("\n");

export const DEEPSEEK_SYNC_FILE_MESSAGE =
  "The attached file is the rest of our conversation that this window missed: \"Me\" is me, \"You\" is you (your own replies and actions). Carry on from where it ends without mentioning it.";

function block(it: Item): string {
  switch (it.kind) {
    case "user":
      return `Me: ${it.text}`;
    case "assistant":
      return `You: ${it.text}`;
    case "action":
      return `→ ${it.text}`;
  }
}

export function renderTurns(items: readonly Item[]): string {
  return items.map(block).join("\n\n");
}

/** Said alongside an attached snapshot of the project folder. */
export const WORKSPACE_NOTE = "The attached project-files.md is the current state of our project folder, with every file we're working on.";

/**
 * The DeepSeek sync, carried together with the user's next message so DeepSeek
 * answers it directly instead of acknowledging the sync.
 */
export function renderDeepSeekSync(items: readonly Item[], nextMessage: string, note?: string): string {
  return `${DEEPSEEK_SYNC_HEADER}\n\n${renderTurns(items)}${note ? `\n\n${note}` : ""}\n\n---\n\n${nextMessage}`;
}

/** Contents of the .md file attached when a sync is over the paste limit. */
export function renderDeepSeekSyncFile(items: readonly Item[]): string {
  return `# Our conversation (continued)\n\n${DEEPSEEK_SYNC_HEADER}\n\n${renderTurns(items)}\n`;
}

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
}

/**
 * Messages to write into Claude's session file. DeepSeek's replies become
 * Claude's own assistant replies; action notes join the assistant reply they
 * belong to. Consecutive same-role items merge so the history alternates.
 */
export function renderClaudeMessages(items: readonly Item[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const it of items) {
    const role = it.kind === "user" ? "user" : "assistant";
    const text = it.kind === "action" ? `(${it.text})` : it.text;
    const prev = out.at(-1);
    if (prev && prev.role === role) prev.text += (it.kind === "action" ? "\n" : "\n\n") + text;
    else out.push({ role, text });
  }
  return out;
}

/** Fallback when native injection is unavailable: the delta as Claude's first message. */
export function renderClaudeFallbackPrompt(items: readonly Item[]): string {
  const endsWithUser = items.at(-1)?.kind === "user";
  return [
    'Here is our conversation so far, picking up where we left off. "Me" is me. "You" is you: those are your own earlier replies and actions.',
    "Carry on from where it ends, as if you had been here the whole time, without mentioning this recap.",
    "",
    renderTurns(items),
    "",
    "---",
    endsWithUser ? "Please answer my last message." : "Reply with a one-line acknowledgement and wait for my next message.",
  ].join("\n");
}

/**
 * Codex takes history only as a message: the delta becomes its first prompt
 * (or the prompt of a resumed session), addressed to it as its own turns.
 */
export function renderCodexPrompt(items: readonly Item[], resumed: boolean): string {
  const endsWithUser = items.at(-1)?.kind === "user";
  return [
    resumed
      ? 'Here is what happened in our conversation since you last replied. "Me" is me. "You" is you: those are your own replies and actions.'
      : 'Here is our conversation so far, picking up where we left off. "Me" is me. "You" is you: those are your own earlier replies and actions.',
    "Carry on from where it ends, as if you had been here the whole time, without mentioning this recap.",
    "",
    renderTurns(items),
    "",
    "---",
    endsWithUser ? "Please answer my last message." : "Reply with a one-line acknowledgement and wait for my next message.",
  ].join("\n");
}

/** The one-line Codex prompt when the recap travels as a file in the project. */
export function codexFilePrompt(relPath: string): string {
  return `Our conversation so far is in ${relPath}. "Me" is me and "You" is you (your own earlier replies and actions). Read that file, then carry on from where it ends without mentioning it.`;
}
