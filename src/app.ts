import type { Config } from "./core/config.js";
import { err } from "./ui/term.js";

export function runApp(_cfg: Config, _cwd: string, cmd: string | undefined, _rest: string[]): Promise<number> {
  err(`berunda: '${cmd ?? ""}' is not available yet`);
  return Promise.resolve(1);
}
