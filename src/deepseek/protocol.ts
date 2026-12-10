import type { Config } from "../core/config.js";
import type { PageStatus, Toggles } from "./page.js";
import type { StreamDelta } from "./stream-parser.js";

/** Settings the daemon needs from the terminal's (project-merged) config. */
export interface DaemonConfig {
  deepseek: Config["deepseek"];
  chrome: Config["chrome"];
}

export interface DesiredToggles extends Toggles {
  /** Set when the user changed the toggle from the terminal since the last send. */
  thinkDirty: boolean;
  searchDirty: boolean;
}

export type Request =
  | { op: "ping" }
  | { op: "open"; chatUrl: string | null }
  | { op: "status" }
  | { op: "toggles" }
  | { op: "send"; text: string; files?: string[]; chatUrl: string | null; toggles: DesiredToggles }
  | { op: "show" }
  | { op: "login" }
  | { op: "newChat" }
  | { op: "doctor"; chatUrl: string | null }
  | { op: "stop" };

export interface Envelope {
  id: number;
  token: string;
  config: DaemonConfig;
  req: Request;
}

export interface WireError {
  component: string;
  message: string;
  configKey: string;
  hint?: string;
}

export type DaemonEvent =
  | { type: "delta"; delta: StreamDelta }
  | { type: "blocked"; reason: string }
  | { type: "info"; message: string };

export interface PingResult {
  pid: number;
  version: string;
  chrome: boolean;
  url: string;
}

export interface SendResultWire {
  answer: string;
  reasoning: string;
  source: "stream" | "page";
  chatUrl: string;
  toggles: Toggles;
  /** Toggles the user changed in the browser, adopted as the new desired state. */
  adopted: Partial<Toggles>;
  dailyCount: number;
  warning?: string;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  configKey?: string;
}

export interface StatusResult extends PageStatus {
  toggles: Toggles | null;
}

export type Reply =
  | { id: number; type: "event"; event: DaemonEvent }
  | { id: number; type: "result"; result: unknown }
  | { id: number; type: "error"; error: WireError };

/** Newline-delimited JSON framing. */
export class LineReader {
  private buf = "";
  constructor(private readonly onLine: (line: string) => void) {}
  push(chunk: Buffer | string): void {
    this.buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) !== -1) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (line.trim()) this.onLine(line);
    }
  }
}
