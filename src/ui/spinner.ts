import { fg, t } from "./theme.js";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** A one-line spinner that erases itself; does nothing when output isn't a terminal. */
export class Spinner {
  private timer: NodeJS.Timeout | null = null;
  private i = 0;
  private started = 0;

  constructor(private readonly enabled = process.stdout.isTTY) {}

  start(label: string, color: string): void {
    if (!this.enabled || this.timer) return;
    this.started = Date.now();
    const paint = (): void => {
      const secs = Math.floor((Date.now() - this.started) / 1000);
      const frame = FRAMES[this.i++ % FRAMES.length] ?? "·";
      process.stdout.write(`\r\x1b[2K${fg(color)(frame)} ${t.muted(label)}${secs >= 2 ? t.faint(` ${secs}s`) : ""}`);
    };
    paint();
    this.timer = setInterval(paint, 80);
    this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    process.stdout.write("\r\x1b[2K");
  }

  get running(): boolean {
    return this.timer !== null;
  }
}
