import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { configWith, type Config } from "../../src/core/config.js";
import { DaemonClient } from "../../src/deepseek/client.js";
import { Daemon } from "../../src/deepseek/daemon.js";
import { tmpDir } from "../helpers.js";
import { startMock, type MockOptions, type MockServer } from "../mock/server.js";

export interface Harness {
  mock: MockServer;
  daemon: Daemon;
  client: DaemonClient;
  cfg: Config;
  profileDir: string;
  /** A second CDP connection, playing the user's hands in the browser. */
  userPage(): Promise<Page>;
  close(): Promise<void>;
}

export function socketPath(): string {
  const id = crypto.randomBytes(4).toString("hex");
  return process.platform === "win32" ? `\\\\.\\pipe\\berunda-test-${id}` : path.join(os.tmpdir(), `bt-${id}.sock`);
}

export async function startHarness(mockOpts: MockOptions = {}, override: Record<string, never> | Record<string, Record<string, string | number | boolean>> = {}): Promise<Harness> {
  const mock = await startMock(mockOpts);
  const dataDir = tmpDir("berunda-data-");
  const profileDir = path.join(dataDir, "profile");
  const socket = socketPath();
  const daemon = new Daemon({ socketPath: socket, dataDir, writeInfo: false });
  const info = await daemon.listen();
  const cfg = configWith({
    ...override,
    deepseek: { url: mock.url, min_send_gap_s: 0, retry_wait_s: 1, reply_timeout_s: 30, ...(override.deepseek ?? {}) },
    chrome: { profile_dir: profileDir, headless: process.env.BERUNDA_TEST_HEADED !== "1", ...(override.chrome ?? {}) },
  });
  const client = DaemonClient.fromConfig(cfg, { socket, token: info.token });
  let browser: Browser | null = null;
  return {
    mock,
    daemon,
    client,
    cfg,
    profileDir,
    async userPage() {
      if (!browser || !browser.isConnected()) {
        const port = fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8").split("\n")[0];
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      }
      const pages = browser.contexts()[0]?.pages() ?? [];
      const p = pages.find((x) => x.url().startsWith(mock.url));
      if (!p) throw new Error("mock page not open");
      return p;
    },
    async close() {
      await browser?.close().catch(() => undefined);
      await daemon.stop();
      await mock.close();
    },
  };
}
