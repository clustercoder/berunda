import readline from "node:readline";
import { PALETTE, fg, t } from "./theme.js";

export interface MenuOption<T> {
  label: string;
  value: T;
  hint?: string;
  /** A single key that picks this option at once. */
  key?: string;
}

/**
 * An arrow-key menu: ↑/↓ (or j/k) to move, Enter to pick, a hotkey to pick at
 * once, Esc to cancel (resolves null). The caller must not have a readline
 * interface open on stdin while it runs.
 */
export function select<T>(title: string, options: MenuOption<T>[], initial = 0, accent: string = PALETTE.deepseek): Promise<T | null> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    let idx = Math.max(0, Math.min(options.length - 1, initial));
    let drawn = 0;
    const render = (): void => {
      if (drawn) process.stdout.write(`\x1b[${drawn}A`);
      const lines = [
        `${fg(accent)("?")} ${t.bold(title)} ${t.faint("↑↓ move · enter pick · esc cancel")}`,
        ...options.map((o, i) => {
          const on = i === idx;
          const key = o.key ? t.faint(`[${o.key}] `) : "";
          const label = on ? fg(accent)(t.bold(`❯ ${o.label}`)) : `  ${o.label}`;
          return `  ${label} ${key}${o.hint ? t.muted(o.hint) : ""}`;
        }),
      ];
      process.stdout.write(lines.map((l) => `\r\x1b[2K${l}`).join("\n") + "\n");
      drawn = lines.length;
    };
    const finish = (v: T | null): void => {
      stdin.off("keypress", onKey);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      // Collapse the menu to one line naming the choice.
      process.stdout.write(`\x1b[${drawn}A\x1b[0J`);
      const chosen = v === null ? t.muted("cancelled") : fg(accent)(options.find((o) => o.value === v)?.label ?? "");
      process.stdout.write(`${fg(accent)("✓")} ${t.bold(title)} ${chosen}\n`);
      resolve(v);
    };
    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean } | undefined): void => {
      const name = key?.name ?? "";
      if ((key?.ctrl && name === "c") || name === "escape") return finish(null);
      if (name === "up" || name === "k") idx = (idx - 1 + options.length) % options.length;
      else if (name === "down" || name === "j" || name === "tab") idx = (idx + 1) % options.length;
      else if (name === "return" || name === "enter") return finish(options[idx]?.value ?? null);
      else {
        const hit = options.find((o) => o.key && o.key === str?.toLowerCase());
        if (hit) return finish(hit.value);
        return;
      }
      render();
    };
    readline.emitKeypressEvents(stdin);
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    stdin.on("keypress", onKey);
    render();
  });
}
