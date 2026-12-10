import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { daemonSocketPath, userConfigDir, userDataDir } from "../../src/core/paths.js";
import { ensureGitignored, ensureProject, isGitignored } from "../../src/core/project.js";
import { defaultState, readState, writeState } from "../../src/core/state.js";
import { estimateTokens, formatTokens } from "../../src/core/tokens.js";
import { tmpDir } from "../helpers.js";

describe("tokens", () => {
  it("estimates roughly four chars per token", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("a".repeat(400))).toBe(100);
  });
  it("counts CJK characters individually", () => {
    expect(estimateTokens("深度思考")).toBe(4);
  });
  it("formats", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(2100)).toBe("2.1k");
  });
});

describe("paths", () => {
  const env = {};
  it("picks per-OS config dirs", () => {
    expect(userConfigDir("win32", { APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "C:\\Users\\a")).toBe("C:\\Users\\a\\AppData\\Roaming\\berunda");
    expect(userConfigDir("darwin", env, "/Users/a")).toBe("/Users/a/Library/Application Support/berunda");
    expect(userConfigDir("linux", env, "/home/a")).toBe("/home/a/.config/berunda");
    expect(userConfigDir("linux", { XDG_CONFIG_HOME: "/x" }, "/home/a")).toBe("/x/berunda");
    expect(userDataDir("linux", env, "/home/a")).toBe("/home/a/.local/share/berunda");
  });
  it("uses a named pipe on Windows and a socket elsewhere", () => {
    expect(daemonSocketPath("win32", {})).toMatch(/^\\\\\.\\pipe\\berunda-/);
    expect(daemonSocketPath("linux", { XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(path.join("/run/user/1000", "berunda.sock"));
  });
});

describe("project", () => {
  it("creates .berunda and git-ignores it once", () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/");
    ensureProject(dir);
    expect(fs.existsSync(path.join(dir, ".berunda", "handoffs"))).toBe(true);
    expect(isGitignored(dir)).toBe(true);
    expect(ensureGitignored(dir)).toBe(false);
    const text = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(text.match(/\.berunda\//g)).toHaveLength(1);
    expect(text.startsWith("node_modules/\n")).toBe(true);
  });
});

describe("state", () => {
  it("round-trips and defaults missing fields", () => {
    const dir = tmpDir();
    const f = path.join(dir, "state.json");
    const s = defaultState(true, true);
    expect(readState(f, s)).toEqual(s);
    writeState(f, { ...s, deepseek_chat_url: "https://chat.deepseek.com/a/chat/s/x" });
    expect(readState(f, s).deepseek_chat_url).toBe("https://chat.deepseek.com/a/chat/s/x");
    fs.writeFileSync(f, JSON.stringify({ active_head: "claude" }));
    const r = readState(f, s);
    expect(r.active_head).toBe("claude");
    expect(r.think).toBe(true);
  });
  it("names the file on bad JSON", () => {
    const dir = tmpDir();
    const f = path.join(dir, "state.json");
    fs.writeFileSync(f, "{");
    expect(() => readState(f, defaultState(true, true))).toThrow(/state.json/);
  });
});
