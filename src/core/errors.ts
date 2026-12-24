/**
 * Every failure BERUNDA reports names the component that failed and the
 * config key a user would change to fix it.
 */
export type Component =
  | "config"
  | "transcript"
  | "state"
  | "handoff"
  | "chrome"
  | "daemon"
  | "deepseek-session"
  | "deepseek-selectors"
  | "deepseek-toggles"
  | "deepseek-stream"
  | "deepseek-rate"
  | "claude-binary"
  | "claude-session"
  | "claude-import"
  | "codex-binary"
  | "codex-session"
  | "codex-import"
  | "ollama"
  | "workspace"
  | "project"
  | "export";

export class BerundaError extends Error {
  readonly component: Component;
  readonly configKey: string;
  readonly hint: string | undefined;

  constructor(component: Component, message: string, configKey: string, hint?: string) {
    super(message);
    this.name = "BerundaError";
    this.component = component;
    this.configKey = configKey;
    this.hint = hint;
  }

  format(): string {
    const lines = [`[${this.component}] ${this.message}`, `  config key: ${this.configKey}`];
    if (this.hint) lines.push(`  hint: ${this.hint}`);
    return lines.join("\n");
  }
}

export function formatError(err: unknown): string {
  if (err instanceof BerundaError) return err.format();
  if (err instanceof Error) return `[berunda] ${err.message}`;
  return `[berunda] ${String(err)}`;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
