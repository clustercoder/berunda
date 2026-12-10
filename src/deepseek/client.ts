import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../core/config.js";
import { BerundaError, errorMessage, type Component } from "../core/errors.js";
import { daemonSocketPath, userDataDir } from "../core/paths.js";
import { buildId } from "../version.js";
import { infoFile, type DaemonInfo } from "./daemon.js";
import { LineReader, type DaemonConfig, type DaemonEvent, type Envelope, type Reply, type Request } from "./protocol.js";

export interface Endpoint {
  socket: string;
  token: string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function readDaemonInfo(dataDir = userDataDir()): DaemonInfo | null {
  try {
    return JSON.parse(fs.readFileSync(infoFile(dataDir), "utf8")) as DaemonInfo;
  } catch {
    return null;
  }
}

/** Talks to the daemon over its local socket (named pipe on Windows). */
export class DaemonClient {
  private nextId = 1;

  constructor(
    private readonly endpoint: Endpoint,
    private readonly config: DaemonConfig,
  ) {}

  static fromConfig(cfg: Config, endpoint: Endpoint): DaemonClient {
    return new DaemonClient(endpoint, { deepseek: cfg.deepseek, chrome: cfg.chrome });
  }

  request<T>(req: Request, onEvent?: (e: DaemonEvent) => void): Promise<T> {
    const id = this.nextId++;
    const env: Envelope = { id, token: this.endpoint.token, config: this.config, req };
    return new Promise<T>((resolve, reject) => {
      const sock = net.connect(this.endpoint.socket);
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        sock.end();
        fn();
      };
      const reader = new LineReader((line) => {
        let r: Reply;
        try {
          r = JSON.parse(line) as Reply;
        } catch {
          return;
        }
        if (r.id !== id) return;
        if (r.type === "event") onEvent?.(r.event);
        else if (r.type === "result") done(() => resolve(r.result as T));
        else done(() => reject(new BerundaError(r.error.component as Component, r.error.message, r.error.configKey, r.error.hint)));
      });
      sock.on("connect", () => sock.write(JSON.stringify(env) + "\n"));
      sock.on("data", (d) => reader.push(d));
      sock.on("error", (err) =>
        done(() => reject(new BerundaError("daemon", `Lost the connection to the BERUNDA daemon: ${err.message}`, "(run `berunda doctor`)"))),
      );
      sock.on("close", () =>
        done(() => reject(new BerundaError("daemon", "The BERUNDA daemon closed the connection before answering", "(see daemon.log in the BERUNDA data folder)"))),
      );
    });
  }
}

async function reachable(ep: Endpoint): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(ep.socket);
    s.once("connect", () => {
      s.end();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

/** The compiled CLI entry, used to start the daemon as a background process. */
function cliEntry(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
}

/**
 * Connect to the running daemon, starting it in the background if needed.
 * The daemon keeps Chrome and the DeepSeek page warm between messages.
 */
export async function ensureDaemon(opts: { dataDir?: string; socket?: string; start?: boolean } = {}): Promise<Endpoint> {
  const dataDir = opts.dataDir ?? userDataDir();
  const socket = opts.socket ?? daemonSocketPath();
  const info = readDaemonInfo(dataDir);
  if (info && info.socket === socket && (await reachable({ socket, token: info.token }))) {
    if (info.build === buildId() || opts.start === false) return { socket, token: info.token };
    // A daemon from another build of BERUNDA: stop it and start this one.
    await stopEndpoint({ socket, token: info.token });
    for (let i = 0; i < 50 && (await reachable({ socket, token: info.token })); i++) await sleep(100);
  }
  if (opts.start === false) throw new BerundaError("daemon", "The BERUNDA daemon is not running", "(run `berunda` to start it)");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(path.join(dataDir, "daemon.log"), "a", 0o600);
  // A single-file build has no cli.js on disk: the executable is the CLI.
  const entry = cliEntry();
  const args = fs.existsSync(entry) ? [entry, "__daemon"] : ["__daemon"];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
    env: { ...process.env, BERUNDA_DATA_DIR: dataDir, BERUNDA_SOCKET: socket },
  });
  child.unref();
  fs.closeSync(logFd);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const i = readDaemonInfo(dataDir);
    if (i && i.socket === socket && i.pid === child.pid && (await reachable({ socket, token: i.token }))) return { socket, token: i.token };
    await sleep(150);
  }
  throw new BerundaError("daemon", `The BERUNDA daemon did not start (see ${path.join(dataDir, "daemon.log")})`, "(daemon.log)");
}

async function stopEndpoint(ep: Endpoint): Promise<void> {
  const { DEFAULT_CONFIG } = await import("../core/config.js");
  await DaemonClient.fromConfig(DEFAULT_CONFIG, ep)
    .request({ op: "stop" })
    .catch(() => undefined);
}

export async function stopDaemon(cfg: Config, dataDir = userDataDir()): Promise<boolean> {
  try {
    const ep = await ensureDaemon({ dataDir, start: false });
    await DaemonClient.fromConfig(cfg, ep).request({ op: "stop" });
    return true;
  } catch (err) {
    if (err instanceof BerundaError && err.component === "daemon") return false;
    throw new Error(errorMessage(err), { cause: err });
  }
}
