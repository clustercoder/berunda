import fs from "node:fs";
import path from "node:path";
import { BerundaError, errorMessage } from "./errors.js";
import { estimateTokens } from "./tokens.js";

export type Head = "deepseek" | "claude";
export const HEADS: readonly Head[] = ["deepseek", "claude"];
export type Role = "user" | "assistant" | "action";
export type ActionKind = "edit" | "write" | "run" | "read" | "search" | "other";

export interface ActionInfo {
  kind: ActionKind;
  /** File path, command, or query the action targeted. */
  target: string;
  /** Short result such as "+12 −3" or "exit 1". */
  result: string;
  /** Number of items folded into this note, e.g. "Read 4 files". */
  count?: number;
}

export interface Turn {
  id: number;
  role: Role;
  head?: Head;
  text: string;
  action?: ActionInfo;
  detail_ref?: string;
  seen_by: Head[];
  tokens: number;
  ts: string;
}

interface TurnLine extends Turn {
  kind: "turn";
}

/** seen_by updates are appended as events; the log is never rewritten in place. */
interface SeenLine {
  kind: "seen";
  head: Head;
  ids: number[];
  ts: string;
}

type Line = TurnLine | SeenLine;

export interface NewTurn {
  role: Role;
  head?: Head;
  text: string;
  action?: ActionInfo;
  detail_ref?: string;
  seen_by?: Head[];
  ts?: string;
}

function isHead(v: unknown): v is Head {
  return v === "deepseek" || v === "claude";
}

function parseLine(raw: string): Line | undefined {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (o.kind === "seen" && isHead(o.head) && Array.isArray(o.ids)) {
    return { kind: "seen", head: o.head, ids: o.ids.filter((x): x is number => typeof x === "number"), ts: typeof o.ts === "string" ? o.ts : "" };
  }
  if (o.kind === "turn" && typeof o.id === "number" && typeof o.text === "string" && (o.role === "user" || o.role === "assistant" || o.role === "action")) {
    return v as TurnLine;
  }
  return undefined;
}

export class Transcript {
  readonly file: string;
  private readonly turns: Turn[] = [];
  private readonly byId = new Map<number, Turn>();
  private nextId = 1;
  private recovered = 0;
  private rev = 0;

  private constructor(file: string) {
    this.file = file;
  }

  /** Number of bytes dropped from an incomplete final line on load. */
  get recoveredBytes(): number {
    return this.recovered;
  }

  static open(file: string): Transcript {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    let buf: Buffer;
    try {
      buf = fs.readFileSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new BerundaError("transcript", `Cannot read ${file}: ${errorMessage(err)}`, "(file permissions on .berunda/)");
      }
      buf = Buffer.alloc(0);
    }
    const t = new Transcript(file);
    let pos = 0;
    let validLen = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl === -1) break; // incomplete final line from a crash mid-write
      const raw = buf.subarray(pos, nl).toString("utf8");
      pos = nl + 1;
      if (raw.trim() === "") {
        validLen = pos;
        continue;
      }
      const line = parseLine(raw);
      if (!line) {
        // A bad line in the middle means a damaged file: refuse rather than guess.
        if (pos < buf.length) {
          throw new BerundaError("transcript", `Corrupt record ending at byte ${pos} of ${file}`, "(repair or move .berunda/session.jsonl)");
        }
        break;
      }
      t.apply(line);
      validLen = pos;
    }
    if (validLen < buf.length) {
      t.recovered = buf.length - validLen;
      fs.truncateSync(file, validLen);
    }
    return t;
  }

  /** Changes on every append or seen update; used to cache prepared handoffs. */
  get revision(): number {
    return this.rev;
  }

  private apply(line: Line): void {
    this.rev++;
    if (line.kind === "turn") {
      const copy: Turn = { ...line, seen_by: [...line.seen_by] };
      delete (copy as Partial<TurnLine>).kind;
      this.turns.push(copy);
      this.byId.set(copy.id, copy);
      this.nextId = Math.max(this.nextId, copy.id + 1);
    } else {
      for (const id of line.ids) {
        const turn = this.byId.get(id);
        if (turn && !turn.seen_by.includes(line.head)) turn.seen_by.push(line.head);
      }
    }
  }

  private write(line: Line): void {
    try {
      fs.appendFileSync(this.file, JSON.stringify(line) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      throw new BerundaError("transcript", `Cannot append to ${this.file}: ${errorMessage(err)}`, "(file permissions on .berunda/)");
    }
  }

  append(input: NewTurn): Turn {
    const turn: Turn = {
      id: this.nextId,
      role: input.role,
      ...(input.head ? { head: input.head } : {}),
      text: input.text,
      ...(input.action ? { action: input.action } : {}),
      ...(input.detail_ref ? { detail_ref: input.detail_ref } : {}),
      seen_by: [...new Set(input.seen_by ?? [])],
      tokens: estimateTokens(input.text),
      ts: input.ts ?? new Date().toISOString(),
    };
    this.write({ kind: "turn", ...turn });
    this.apply({ kind: "turn", ...turn });
    return turn;
  }

  markSeen(head: Head, ids: number[]): void {
    const fresh = ids.filter((id) => {
      const t = this.byId.get(id);
      return t !== undefined && !t.seen_by.includes(head);
    });
    if (fresh.length === 0) return;
    const line: SeenLine = { kind: "seen", head, ids: fresh, ts: new Date().toISOString() };
    this.write(line);
    this.apply(line);
  }

  all(): readonly Turn[] {
    return this.turns;
  }

  get(id: number): Turn | undefined {
    return this.byId.get(id);
  }

  unseenBy(head: Head): Turn[] {
    return this.turns.filter((t) => !t.seen_by.includes(head));
  }

  totalTokens(): number {
    let n = 0;
    for (const t of this.turns) n += t.tokens;
    return n;
  }

  last(n: number): Turn[] {
    return this.turns.slice(Math.max(0, this.turns.length - n));
  }
}
