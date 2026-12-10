import fs from "node:fs";
import path from "node:path";
import { daemonSocketPath, userDataDir } from "./core/paths.js";
import { Daemon } from "./deepseek/daemon.js";

/** Entry point of the background daemon process (`berunda __daemon`). */
export async function daemonMain(): Promise<void> {
  const dataDir = userDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const log = (line: string): void => {
    // The log records events only, never message content.
    try {
      fs.appendFileSync(path.join(dataDir, "daemon.log"), `${new Date().toISOString()} ${line}\n`);
    } catch {
      // logging is best effort
    }
  };
  const daemon = new Daemon({ socketPath: daemonSocketPath(), dataDir, log, onStopped: () => setTimeout(() => process.exit(0), 100) });
  await daemon.listen();
  const shutdown = (): void => {
    void daemon.stop();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
