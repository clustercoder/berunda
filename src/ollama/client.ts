import { BerundaError, errorMessage } from "../core/errors.js";

/**
 * A small client for a local Ollama server's HTTP API (no keys: Ollama serves
 * on localhost). Only three endpoints are used: /api/version, /api/tags and
 * /api/chat (streamed as one JSON object per line).
 */

export interface OllamaModel {
  name: string;
  size: number;
  family: string;
  parameters: string;
}

export interface OllamaMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatDelta {
  answer?: string;
  reasoning?: string;
}

export interface ChatResult {
  answer: string;
  reasoning: string;
  promptTokens: number;
  replyTokens: number;
}

/** "auto" → $OLLAMA_HOST (which may lack a scheme or say 0.0.0.0) or the default port on localhost. */
export function resolveHost(setting: string, env = process.env): string {
  let h = setting === "auto" ? (env.OLLAMA_HOST ?? "").trim() || "http://127.0.0.1:11434" : setting.trim();
  if (!/^https?:\/\//i.test(h)) h = `http://${h}`;
  h = h.replace(/\/+$/, "");
  const url = new URL(h);
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  if (!url.port && url.protocol === "http:" && setting === "auto") url.port = "11434";
  return url.origin;
}

function unreachable(host: string, err: unknown): BerundaError {
  return new BerundaError("ollama", `Cannot reach Ollama at ${host}: ${errorMessage(err)}`, "ollama.host", "Start it with `ollama serve` (or open the Ollama app), or set ollama.host.");
}

async function getJson(host: string, p: string, timeoutMs: number): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${host}${p}`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw unreachable(host, err);
  }
  if (!res.ok) throw new BerundaError("ollama", `Ollama answered ${res.status} for ${p}`, "ollama.host");
  return res.json();
}

export async function ollamaVersion(host: string, timeoutMs = 3000): Promise<string> {
  const v = (await getJson(host, "/api/version", timeoutMs)) as { version?: unknown };
  return typeof v.version === "string" ? v.version : "?";
}

export async function listModels(host: string, timeoutMs = 5000): Promise<OllamaModel[]> {
  const v = (await getJson(host, "/api/tags", timeoutMs)) as { models?: unknown };
  if (!Array.isArray(v.models)) return [];
  return v.models.flatMap((m: unknown) => {
    if (typeof m !== "object" || m === null) return [];
    const o = m as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name : typeof o.model === "string" ? o.model : "";
    if (!name) return [];
    const d = typeof o.details === "object" && o.details !== null ? (o.details as Record<string, unknown>) : {};
    return [{ name, size: typeof o.size === "number" ? o.size : 0, family: typeof d.family === "string" ? d.family : "", parameters: typeof d.parameter_size === "string" ? d.parameter_size : "" }];
  });
}

export interface ChatOptions {
  host: string;
  model: string;
  messages: OllamaMessage[];
  contextTokens: number;
  think: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Stream one chat reply. `onDelta` gets each piece as it arrives. */
export async function chat(opts: ChatOptions, onDelta: (d: ChatDelta) => void): Promise<ChatResult> {
  const body = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
    options: { num_ctx: opts.contextTokens },
    ...(opts.think ? { think: true } : {}),
  };
  const signals = [AbortSignal.timeout(opts.timeoutMs), ...(opts.signal ? [opts.signal] : [])];
  let res: Response;
  try {
    res = await fetch(`${opts.host}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.any(signals) });
  } catch (err) {
    throw unreachable(opts.host, err);
  }
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    let msg = text;
    try {
      const j = JSON.parse(text) as { error?: unknown };
      if (typeof j.error === "string") msg = j.error;
    } catch {
      // not JSON
    }
    const hint = res.status === 404 ? `Pull it with \`ollama pull ${opts.model}\`, or pick another with /ollama.` : undefined;
    throw new BerundaError("ollama", `Ollama could not answer with ${opts.model}: ${msg || `HTTP ${res.status}`}`, "ollama.model", hint);
  }
  let answer = "";
  let reasoning = "";
  let promptTokens = 0;
  let replyTokens = 0;
  const decoder = new TextDecoder();
  let pending = "";
  const handle = (line: string): void => {
    if (!line.trim()) return;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof o.error === "string") throw new BerundaError("ollama", `Ollama stopped: ${o.error}`, "ollama.model");
    const m = typeof o.message === "object" && o.message !== null ? (o.message as Record<string, unknown>) : {};
    const d: ChatDelta = {};
    if (typeof m.thinking === "string" && m.thinking) {
      reasoning += m.thinking;
      d.reasoning = m.thinking;
    }
    if (typeof m.content === "string" && m.content) {
      answer += m.content;
      d.answer = m.content;
    }
    if (d.answer || d.reasoning) onDelta(d);
    if (o.done === true) {
      promptTokens = typeof o.prompt_eval_count === "number" ? o.prompt_eval_count : 0;
      replyTokens = typeof o.eval_count === "number" ? o.eval_count : 0;
    }
  };
  try {
    for await (const chunk of res.body) {
      pending += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf("\n")) !== -1) {
        handle(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
    }
    handle(pending + decoder.decode());
  } catch (err) {
    if (err instanceof BerundaError) throw err;
    throw new BerundaError("ollama", `The reply from Ollama was cut off: ${errorMessage(err)}`, "ollama.reply_timeout_s");
  }
  return { answer, reasoning, promptTokens, replyTokens };
}
