import os from "node:os";
import path from "node:path";

export type Platform = "win32" | "darwin" | "linux";

export function currentPlatform(): Platform {
  const p = process.platform;
  if (p === "win32" || p === "darwin") return p;
  return "linux";
}

/** Folder for the user-level berunda.toml. */
export function userConfigDir(platform: Platform = currentPlatform(), env = process.env, home = os.homedir()): string {
  if (env.BERUNDA_CONFIG_DIR) return env.BERUNDA_CONFIG_DIR;
  if (platform === "win32") return path.win32.join(env.APPDATA ?? path.win32.join(home, "AppData", "Roaming"), "berunda");
  if (platform === "darwin") return path.posix.join(home, "Library", "Application Support", "berunda");
  return path.posix.join(env.XDG_CONFIG_HOME ?? path.posix.join(home, ".config"), "berunda");
}

/** Folder for machine-local data: the Chrome profile, daemon state. */
export function userDataDir(platform: Platform = currentPlatform(), env = process.env, home = os.homedir()): string {
  if (env.BERUNDA_DATA_DIR) return env.BERUNDA_DATA_DIR;
  if (platform === "win32") return path.win32.join(env.LOCALAPPDATA ?? path.win32.join(home, "AppData", "Local"), "berunda");
  if (platform === "darwin") return path.posix.join(home, "Library", "Application Support", "berunda");
  return path.posix.join(env.XDG_DATA_HOME ?? path.posix.join(home, ".local", "share"), "berunda");
}

export function defaultProfileDir(): string {
  return path.join(userDataDir(), "chrome-profile");
}

/**
 * Local control socket for the daemon. A named pipe on Windows, a Unix socket
 * elsewhere. The Unix socket lives in a 0700 folder so only this user can reach it.
 */
export function daemonSocketPath(platform: Platform = currentPlatform(), env = process.env): string {
  if (env.BERUNDA_SOCKET) return env.BERUNDA_SOCKET;
  const user = safeUserName();
  if (platform === "win32") return `\\\\.\\pipe\\berunda-${user}`;
  // Unix socket paths are limited to ~104 bytes, so keep this short.
  const base = env.XDG_RUNTIME_DIR ?? path.join(os.tmpdir(), `berunda-${user}`);
  return path.join(base, "berunda.sock");
}

function safeUserName(): string {
  try {
    return os.userInfo().username.replace(/[^a-zA-Z0-9_-]/g, "_") || "user";
  } catch {
    return "user";
  }
}

export function projectDir(cwd: string): string {
  return path.join(cwd, ".berunda");
}

export const PROJECT_FILES = {
  session: "session.jsonl",
  state: "state.json",
  handoffs: "handoffs",
  details: "details",
  config: "berunda.toml",
  reasoning: "reasoning.jsonl",
} as const;
