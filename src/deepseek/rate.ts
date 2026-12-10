import fs from "node:fs";
import path from "node:path";

/**
 * Human pacing for DeepSeek: a minimum gap between sends and a soft daily
 * message count. Nothing here sends anything; it only delays and warns.
 */
export class RateGuard {
  private lastSend = 0;
  private busy = false;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {}

  isBusy(): boolean {
    return this.busy;
  }

  /** Milliseconds to wait before the next send is allowed. */
  waitMs(minGapS: number): number {
    return Math.max(0, this.lastSend + minGapS * 1000 - this.now());
  }

  begin(): void {
    this.busy = true;
  }

  finish(sent: boolean): void {
    this.busy = false;
    if (sent) this.lastSend = this.now();
  }

  private today(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  dailyCount(): number {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, "utf8")) as { date?: string; count?: number };
      return d.date === this.today() ? (d.count ?? 0) : 0;
    } catch {
      return 0;
    }
  }

  /** Count one sent message; returns the new count for today. */
  count(): number {
    const n = this.dailyCount() + 1;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ date: this.today(), count: n }), { mode: 0o600 });
    } catch {
      // The soft limit is a warning only; failing to persist it is not fatal.
    }
    return n;
  }
}
