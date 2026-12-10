import type { Config } from "../core/config.js";
import type { DoctorCheck } from "../deepseek/protocol.js";

/** Claude Code checks for `berunda doctor` (filled in with the Claude head). */
export function claudeDoctor(_cfg: Config, _cwd: string, _live: boolean): Promise<DoctorCheck[]> {
  return Promise.resolve([]);
}
