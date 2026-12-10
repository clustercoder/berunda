import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";

/**
 * Identifies this exact build, so a terminal never talks to a daemon left
 * running from an older install.
 */
export function buildId(): string {
  try {
    const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
    return `${VERSION}+${Math.floor(fs.statSync(entry).mtimeMs)}`;
  } catch {
    return VERSION;
  }
}
