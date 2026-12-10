import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BerundaError } from "../core/errors.js";
import { currentPlatform, defaultProfileDir, type Platform } from "../core/paths.js";

/** Candidate Chrome executables per OS, most likely first. */
export function chromeCandidates(platform: Platform = currentPlatform(), env = process.env, home = os.homedir()): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA, "C:\\Program Files", "C:\\Program Files (x86)"].filter(
      (x): x is string => Boolean(x),
    );
    return [...new Set(roots)].map((r) => path.win32.join(r, "Google", "Chrome", "Application", "chrome.exe"));
  }
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
  const dirs = (env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":").concat(["/usr/bin", "/opt/google/chrome", "/snap/bin"]);
  const out: string[] = [];
  for (const d of [...new Set(dirs)]) for (const n of names) out.push(path.posix.join(d, n));
  out.push("/opt/google/chrome/chrome");
  return out;
}

export function findChrome(configured: string, exists: (p: string) => boolean = fileExists): string {
  if (configured !== "auto") {
    if (!exists(configured)) {
      throw new BerundaError("chrome", `Chrome not found at ${configured}`, "chrome.path", 'Set it to your Chrome executable, or "auto".');
    }
    return configured;
  }
  for (const c of chromeCandidates()) if (exists(c)) return c;
  throw new BerundaError(
    "chrome",
    "Could not find an installed Google Chrome",
    "chrome.path",
    "Install Google Chrome, or set chrome.path to its executable in berunda.toml.",
  );
}

function fileExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function resolveProfileDir(configured: string): string {
  return configured === "auto" ? defaultProfileDir() : configured;
}

export interface LaunchedChrome {
  /** http://127.0.0.1:<port> for Playwright's connectOverCDP. */
  endpoint: string;
  port: number;
  process: ChildProcess | null;
  /** True when an already running Chrome with this profile was reused. */
  reused: boolean;
}

const PORT_FILE = "DevToolsActivePort";

function readPortFile(profileDir: string): number | null {
  try {
    const first = fs.readFileSync(path.join(profileDir, PORT_FILE), "utf8").split("\n")[0]?.trim();
    const port = Number(first);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

async function probe(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function pageTargets(port: number): Promise<number> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    const list = (await res.json()) as { type?: string }[];
    return list.filter((t) => t.type === "page").length;
  } catch {
    return 0;
  }
}

/**
 * On macOS, closing Chrome's last window leaves Chrome running with no
 * windows, and nothing can attach to it until a window exists. Open one, the
 * same as clicking the Dock icon.
 */
export async function ensureWindow(port: number, url: string): Promise<void> {
  if ((await pageTargets(port)) > 0) return;
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
  const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl: string };
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new BerundaError("chrome", "Chrome did not open a window when asked", "chrome.profile_dir"));
    }, 10000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url, newWindow: true } }));
    ws.onmessage = () => {
      clearTimeout(timer);
      ws.close();
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new BerundaError("chrome", "Cannot reach Chrome's debugging port to open a window", "chrome.profile_dir"));
    };
  });
  for (let i = 0; i < 25 && (await pageTargets(port)) === 0; i++) await new Promise((r) => setTimeout(r, 200));
}

export interface LaunchOptions {
  executable: string;
  profileDir: string;
  url: string;
  headless: boolean;
  timeoutMs?: number;
}

/**
 * Start the user's installed Chrome as a normal window with the dedicated
 * BERUNDA profile. Port 0 lets Chrome pick a random free port; it is bound to
 * 127.0.0.1 and written to DevToolsActivePort in the profile folder. A Chrome
 * already running with this profile is reused instead of started twice.
 */
export async function launchChrome(opts: LaunchOptions): Promise<LaunchedChrome> {
  fs.mkdirSync(opts.profileDir, { recursive: true, mode: 0o700 });
  const existing = readPortFile(opts.profileDir);
  if (existing !== null && (await probe(existing))) {
    await ensureWindow(existing, opts.url);
    return { endpoint: `http://127.0.0.1:${existing}`, port: existing, process: null, reused: true };
  }
  try {
    fs.rmSync(path.join(opts.profileDir, PORT_FILE), { force: true });
  } catch {
    // stale file from a crash; Chrome rewrites it
  }
  const args = [
    `--user-data-dir=${opts.profileDir}`,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    ...(opts.headless ? ["--headless=new"] : []),
    // Only for CI containers whose kernel blocks Chrome's sandbox; never set by BERUNDA itself.
    ...(process.env.BERUNDA_CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
    opts.url,
  ];
  const child = spawn(opts.executable, args, { stdio: "ignore", detached: false });
  const proc: { exited: number | null } = { exited: null };
  child.on("exit", (code) => {
    proc.exited = code ?? -1;
  });
  child.on("error", () => {
    proc.exited = -1;
  });
  const deadline = Date.now() + (opts.timeoutMs ?? 30000);
  while (Date.now() < deadline) {
    if (proc.exited !== null) {
      throw new BerundaError(
        "chrome",
        `Chrome exited during start (code ${proc.exited}). If Chrome is already open with this profile from another tool, close it.`,
        "chrome.profile_dir",
      );
    }
    const port = readPortFile(opts.profileDir);
    if (port !== null && (await probe(port))) {
      return { endpoint: `http://127.0.0.1:${port}`, port, process: child, reused: false };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill();
  throw new BerundaError("chrome", "Chrome started but its debugging port never came up", "chrome.path");
}
