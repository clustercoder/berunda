import pc from "picocolors";

export const ui = {
  dim: (s: string): string => pc.dim(s),
  bold: (s: string): string => pc.bold(s),
  ok: (s: string): string => pc.green(s),
  bad: (s: string): string => pc.red(s),
  warn: (s: string): string => pc.yellow(s),
  head: (s: string): string => pc.cyan(s),
};

export function out(line = ""): void {
  process.stdout.write(line + "\n");
}

export function err(line: string): void {
  process.stderr.write(line + "\n");
}
