/**
 * Tolerant parser for DeepSeek's reply stream.
 *
 * The web app's completion endpoint answers with server-sent events. Each
 * `data:` line is a small patch against a response document:
 *   {"v": {"response": {...}}}                         full snapshot
 *   {"p": "response/fragments", "o": "APPEND", "v": [...]}
 *   {"p": "response/fragments/-1/content", "v": "text"}
 *   {"v": " more"}                                       same path as before
 *   {"p": "response", "o": "BATCH", "v": [{"p": "status", "v": "FINISHED"}]}
 * Older builds used `response/content` and `response/thinking_content`.
 *
 * Rather than match exact shapes, the parser applies the patches to a generic
 * JSON tree and then reads answer and reasoning text from whatever is there.
 * Unknown fields, ops and events are ignored.
 */

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObj = { [k: string]: Json };

export interface StreamDelta {
  answer: string;
  reasoning: string;
}

export interface StreamSnapshot {
  answer: string;
  reasoning: string;
  done: boolean;
  status: string | null;
  responseMessageId: number | null;
  /** Count of data events that changed nothing we understood. */
  ignored: number;
  /** Count of data lines that were not JSON. */
  malformed: number;
}

function isObj(v: Json | undefined): v is JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function splitPath(p: string): string[] {
  return p.split("/").filter((s) => s.length > 0);
}

export class DeepSeekStreamParser {
  private buffer = "";
  private eventName = "";
  private dataLines: string[] = [];
  private root: JsonObj = {};
  private lastPath: string[] | null = null;
  private lastOp: string | null = null;
  private emittedAnswer = 0;
  private emittedReasoning = 0;
  private done = false;
  private ignored = 0;
  private malformed = 0;
  private responseMessageId: number | null = null;

  /** Feed raw stream text; returns new answer/reasoning text since the last call. */
  push(chunk: string): StreamDelta {
    this.buffer += chunk.replace(/\r\n?/g, "\n");
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.line(line);
    }
    return this.delta();
  }

  /** Flush a final unterminated event. */
  end(): StreamDelta {
    if (this.buffer) this.line(this.buffer);
    this.buffer = "";
    this.line("");
    this.done = true;
    return this.delta();
  }

  snapshot(): StreamSnapshot {
    const { answer, reasoning } = this.texts();
    return {
      answer,
      reasoning,
      done: this.done,
      status: this.status(),
      responseMessageId: this.responseMessageId,
      ignored: this.ignored,
      malformed: this.malformed,
    };
  }

  /** True once at least one event produced answer or reasoning text. */
  understood(): boolean {
    const t = this.texts();
    return t.answer.length > 0 || t.reasoning.length > 0;
  }

  private line(line: string): void {
    if (line === "") {
      if (this.dataLines.length > 0) this.dispatch(this.eventName, this.dataLines.join("\n"));
      this.eventName = "";
      this.dataLines = [];
      return;
    }
    if (line.startsWith(":")) return;
    const idx = line.indexOf(":");
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? "" : line.slice(idx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.eventName = value;
    else if (field === "data") this.dataLines.push(value);
  }

  private dispatch(event: string, data: string): void {
    if (event === "finish" || event === "close") {
      this.done = true;
      return;
    }
    let msg: Json;
    try {
      msg = JSON.parse(data) as Json;
    } catch {
      if (data.trim() === "[DONE]") this.done = true;
      else this.malformed++;
      return;
    }
    if (!isObj(msg)) {
      this.ignored++;
      return;
    }
    if (event === "ready") {
      const id = msg.response_message_id;
      if (typeof id === "number") this.responseMessageId = id;
      return;
    }
    if (!("v" in msg)) {
      this.ignored++;
      return;
    }
    const value = msg.v ?? null;
    const p = typeof msg.p === "string" ? splitPath(msg.p) : null;
    const o = typeof msg.o === "string" ? msg.o.toUpperCase() : null;
    if (p === null && o === null && this.lastPath === null && isObj(value)) {
      // Full snapshot.
      for (const [k, v] of Object.entries(value)) this.root[k] = v;
      this.captureIds();
      return;
    }
    const path = p ?? this.lastPath;
    if (!path) {
      this.ignored++;
      return;
    }
    const op = o ?? (p === null ? this.lastOp : null);
    this.apply(this.root, path, op, value);
    this.lastPath = path;
    this.lastOp = op;
    this.captureIds();
  }

  private apply(base: JsonObj, path: string[], op: string | null, value: Json): void {
    if (op === "BATCH") {
      if (!Array.isArray(value)) {
        this.ignored++;
        return;
      }
      for (const sub of value) {
        if (!isObj(sub) || typeof sub.p !== "string") continue;
        const subOp = typeof sub.o === "string" ? sub.o.toUpperCase() : null;
        this.apply(base, [...path, ...splitPath(sub.p)], subOp, sub.v ?? null);
      }
      return;
    }
    // Walk to the parent, creating objects as needed.
    let node: Json = base;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i] ?? "";
      const next = this.child(node, seg);
      if (next === undefined) {
        if (!isObj(node)) {
          this.ignored++;
          return;
        }
        node[seg] = {};
        node = node[seg];
      } else {
        node = next;
      }
    }
    const key = path[path.length - 1] ?? "";
    const current = this.child(node, key);
    let next: Json;
    if (op === "APPEND" || (op === null && typeof value === "string" && typeof current === "string")) {
      if (typeof current === "string" && typeof value === "string") next = current + value;
      else if (Array.isArray(current)) next = [...current, ...(Array.isArray(value) ? value : [value])];
      else if (current === undefined || current === null) next = value;
      else {
        this.ignored++;
        return;
      }
    } else if (op === null || op === "SET" || op === "REPLACE") {
      next = value;
    } else {
      this.ignored++; // unknown op
      return;
    }
    this.setChild(node, key, next);
  }

  private child(node: Json, seg: string): Json | undefined {
    if (Array.isArray(node)) {
      const i = Number(seg);
      if (!Number.isInteger(i)) return undefined;
      return node[i < 0 ? node.length + i : i];
    }
    if (isObj(node)) return node[seg];
    return undefined;
  }

  private setChild(node: Json, seg: string, value: Json): void {
    if (Array.isArray(node)) {
      const i = Number(seg);
      if (!Number.isInteger(i)) return;
      const idx = i < 0 ? node.length + i : i;
      if (idx >= 0 && idx <= node.length) node[idx] = value;
    } else if (isObj(node)) {
      node[seg] = value;
    }
  }

  private response(): JsonObj {
    const r = this.root.response;
    return isObj(r) ? r : this.root;
  }

  private captureIds(): void {
    const id = this.response().message_id;
    if (typeof id === "number") this.responseMessageId = id;
  }

  private status(): string | null {
    const r = this.response();
    const s = r.status ?? r.quasi_status;
    return typeof s === "string" ? s : null;
  }

  private texts(): { answer: string; reasoning: string } {
    const r = this.response();
    let answer = "";
    let reasoning = "";
    if (Array.isArray(r.fragments)) {
      for (const f of r.fragments) {
        if (!isObj(f) || typeof f.content !== "string") continue;
        const type = typeof f.type === "string" ? f.type.toUpperCase() : "";
        if (type === "THINK" || type === "THINKING" || type === "REASONING") reasoning += f.content;
        else if (type === "RESPONSE" || type === "ANSWER" || type === "TEXT") answer += f.content;
      }
    }
    if (typeof r.content === "string") answer += r.content;
    if (typeof r.thinking_content === "string") reasoning += r.thinking_content;
    if (typeof r.reasoning_content === "string") reasoning += r.reasoning_content;
    return { answer, reasoning };
  }

  private delta(): StreamDelta {
    const { answer, reasoning } = this.texts();
    const d: StreamDelta = {
      answer: answer.length > this.emittedAnswer ? answer.slice(this.emittedAnswer) : "",
      reasoning: reasoning.length > this.emittedReasoning ? reasoning.slice(this.emittedReasoning) : "",
    };
    this.emittedAnswer = Math.max(this.emittedAnswer, answer.length);
    this.emittedReasoning = Math.max(this.emittedReasoning, reasoning.length);
    if (this.status() === "FINISHED") this.done = true;
    return d;
  }
}
