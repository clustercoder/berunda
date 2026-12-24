import type { Config } from "../core/config.js";
import { BerundaError } from "../core/errors.js";
import type { State } from "../core/state.js";
import { estimateTokens } from "../core/tokens.js";
import { carriesTo, type Turn } from "../core/transcript.js";
import { processDelta } from "../handoff/pipeline.js";
import { renderClaudeMessages } from "../handoff/render.js";
import { chat, listModels, resolveHost, type ChatDelta, type ChatResult, type OllamaMessage, type OllamaModel } from "./client.js";

export interface OllamaRequest {
  messages: OllamaMessage[];
  /** Transcript turns the messages carry. */
  ids: number[];
  /** Older turns left out to fit the context window. */
  dropped: number;
}

/** Share of the context window kept free for the reply. */
const REPLY_SHARE = 0.25;
/** Most of the context window the project files may take. */
export const WORKSPACE_SHARE = 0.4;

export function workspaceSystemMessage(snapshot: string): string {
  return `These are the files of the project we're working on, as they are right now.\n\n${snapshot}`;
}

/**
 * The whole conversation as Ollama chat messages, in the model's own voice:
 * every reply, whichever head wrote it, is an earlier assistant message.
 * Ollama keeps no history, so this is rebuilt on every message, trimmed from
 * the oldest end to fit `ollama.context_tokens`.
 */
export function buildOllamaRequest(turns: readonly Turn[], cfg: Config, next: string | null, workspace: string | null): OllamaRequest {
  const carried = turns.filter((t) => carriesTo(t, "ollama"));
  const items = processDelta(carried, "ollama", cfg);
  const history = renderClaudeMessages(items).map((m): OllamaMessage => ({ role: m.role, content: m.text }));
  if (next !== null) {
    const last = history.at(-1);
    if (last?.role === "user") last.content += `\n\n${next}`;
    else history.push({ role: "user", content: next });
  }
  const ctx = cfg.ollama.context_tokens;
  const system: OllamaMessage[] = workspace ? [{ role: "system", content: workspaceSystemMessage(workspace) }] : [];
  let budget = Math.floor(ctx * (1 - REPLY_SHARE)) - system.reduce((n, m) => n + estimateTokens(m.content) + 4, 0);
  const kept: OllamaMessage[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m) continue;
    const cost = estimateTokens(m.content) + 4;
    // The newest message always goes, even alone over budget.
    if (kept.length > 0 && cost > budget) break;
    kept.unshift(m);
    budget -= cost;
  }
  // Open on a user message where possible.
  while (kept.length > 1 && kept[0]?.role === "assistant") kept.shift();
  return { messages: [...system, ...kept], ids: carried.map((t) => t.id), dropped: history.length - kept.length };
}

/** The Ollama head: a local model, chatted with at BERUNDA's own prompt. */
export class OllamaHead {
  private cachedModels: OllamaModel[] | null = null;
  private resolved = "";

  constructor(
    private readonly cfg: Config,
    private readonly state: State,
    private readonly saveState: () => void,
  ) {}

  host(): string {
    return resolveHost(this.cfg.ollama.host);
  }

  async models(refresh = false): Promise<OllamaModel[]> {
    if (refresh || !this.cachedModels) this.cachedModels = await listModels(this.host());
    return this.cachedModels;
  }

  /** The model in use: chosen with /ollama, else ollama.model, else the first installed. */
  async model(): Promise<string> {
    const chosen = this.state.ollama_model ?? (this.cfg.ollama.model || null);
    if (chosen) return chosen;
    const first = (await this.models())[0];
    if (!first) throw new BerundaError("ollama", `Ollama at ${this.host()} has no models installed`, "ollama.model", "Pull one first, for example `ollama pull llama3.2`.");
    this.resolved = first.name;
    return first.name;
  }

  /** The model name as far as known without asking the server ("" before the first use). */
  current(): string {
    return this.state.ollama_model ?? (this.cfg.ollama.model || this.resolved);
  }

  setModel(name: string): void {
    this.state.ollama_model = name;
    this.saveState();
  }

  send(messages: OllamaMessage[], model: string, onDelta: (d: ChatDelta) => void): Promise<ChatResult> {
    return chat(
      {
        host: this.host(),
        model,
        messages,
        contextTokens: this.cfg.ollama.context_tokens,
        think: this.cfg.ollama.think,
        timeoutMs: this.cfg.ollama.reply_timeout_s * 1000,
      },
      onDelta,
    );
  }
}
