import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tmpDir } from "../helpers.js";
import { startMock, type MockServer } from "../mock/server.js";
import { socketPath } from "./harness.js";

const ROOT = path.join(import.meta.dirname, "..", "..");
const CLI = path.join(ROOT, "dist", "cli.js");
/** Set BERUNDA_TEST_BIN to run the same tests against a single-file build or an installed `berunda`. */
const BIN = process.env.BERUNDA_TEST_BIN;
const FAKE = path.join(ROOT, "test", "fake-claude", process.platform === "win32" ? "claude.cmd" : "fake-claude.mjs");

/** The built CLI, as a user runs it: a first session with piped input, then export, new, doctor. */
describe("berunda CLI (built), first session", () => {
  let mock: MockServer;
  let project: string;
  let env: NodeJS.ProcessEnv;

  // Async on purpose: the mock DeepSeek server lives in this process and must keep serving.
  const run = (args: string[], input = ""): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      const child = BIN
        ? spawn(BIN, args, { cwd: project, env, stdio: ["pipe", "pipe", "pipe"], shell: process.platform === "win32" && /\.cmd$/i.test(BIN) })
        : spawn(process.execPath, [CLI, ...args], { cwd: project, env, stdio: ["pipe", "pipe", "pipe"] });
      let outText = "";
      child.stdout.on("data", (d: Buffer) => (outText += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (outText += d.toString("utf8")));
      child.on("close", (code) => resolve({ code: code ?? -1, out: outText }));
      child.stdin.end(input);
    });

  beforeAll(async () => {
    if (!BIN) execFileSync(process.execPath, [path.join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", path.join(ROOT, "tsconfig.build.json")], { stdio: "inherit" });
    mock = await startMock();
    project = tmpDir("berunda-cli-project-");
    const configDir = tmpDir("berunda-cli-config-");
    const dataDir = tmpDir("berunda-cli-data-");
    fs.writeFileSync(
      path.join(configDir, "berunda.toml"),
      [
        "[deepseek]",
        `url = ${JSON.stringify(mock.url)}`,
        "min_send_gap_s = 0",
        "[chrome]",
        "headless = true",
        `profile_dir = ${JSON.stringify(path.join(dataDir, "profile"))}`,
        "[claude]",
        `binary = ${JSON.stringify(FAKE)}`,
        "",
      ].join("\n"),
    );
    env = {
      ...process.env,
      BERUNDA_CONFIG_DIR: configDir,
      BERUNDA_DATA_DIR: dataDir,
      BERUNDA_SOCKET: socketPath(),
      CLAUDE_CONFIG_DIR: tmpDir("berunda-cli-claude-"),
      NO_COLOR: "1",
    };
  });

  afterAll(async () => {
    await run(["stop"]);
    await mock.close();
  });

  it("prints its version and help", async () => {
    expect((await run(["--version"])).out.trim()).toBe("0.1.0");
    expect((await run(["--help"])).out).toContain("berunda doctor [--live]");
  });

  it("runs a first session: chat, status, quit", async () => {
    const r = await run([], "hello from the first session\n/status\n/history\n/quit\n");
    expect(r.code).toBe(0);
    expect(r.out).toContain("new session");
    expect(r.out).toContain("[deepseek · think · search] > hello from the first session");
    expect(r.out).toContain("Echo: hello from the first session [searched]");
    expect(r.out).toContain("active head:   deepseek");
    expect(fs.readFileSync(path.join(project, ".gitignore"), "utf8")).toContain(".berunda/");
  });

  it("resumes the session and exports it", async () => {
    const r = await run([], "second message\n/quit\n");
    expect(r.out).toContain("resuming 2 turns");
    expect((await run(["export", "out.md"])).out).toContain("Wrote 4 turns to out.md");
    const md = fs.readFileSync(path.join(project, "out.md"), "utf8");
    expect(md).toContain("hello from the first session");
    expect(md).toContain("## #4 · DeepSeek");
  });

  it("starts fresh with `berunda new`, archiving the old session", async () => {
    const r = await run(["new"], "/quit\n");
    expect(r.out).toContain("archived");
    expect(r.out).toContain("new session");
    expect(fs.readdirSync(path.join(project, ".berunda", "archive"))).toHaveLength(1);
  });

  it("doctor checks every component", async () => {
    const r = await run(["doctor"]);
    expect(r.out).toContain("✓ Chrome");
    expect(r.out).toContain("✓ Stream capture");
    expect(r.out).toContain("✓ Claude Code");
    expect(r.out).toContain("✓ Session format");
    expect(r.out).toContain("✓ Project");
    expect(r.code).toBe(0);
  });

  it("names the component and config key when something is wrong", async () => {
    fs.mkdirSync(path.join(project, ".berunda"), { recursive: true });
    fs.writeFileSync(path.join(project, ".berunda", "berunda.toml"), "[deepseek]\nthinkk = true\n");
    const r = await run(["doctor"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("[config] Unknown setting \"deepseek.thinkk\"");
    expect(r.out).toContain("config key: deepseek.thinkk");
    fs.rmSync(path.join(project, ".berunda", "berunda.toml"));
  });
});
