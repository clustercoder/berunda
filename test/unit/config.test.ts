import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, configWith, loadConfig } from "../../src/core/config.js";
import { BerundaError } from "../../src/core/errors.js";
import { tmpDir } from "../helpers.js";

const saved = process.env.BERUNDA_CONFIG_DIR;
afterEach(() => {
  if (saved === undefined) delete process.env.BERUNDA_CONFIG_DIR;
  else process.env.BERUNDA_CONFIG_DIR = saved;
});

describe("config", () => {
  it("works with no files", () => {
    process.env.BERUNDA_CONFIG_DIR = tmpDir();
    const { config, sources } = loadConfig(tmpDir());
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(sources).toEqual([]);
    expect(config.deepseek.think).toBe(true);
    expect(config.deepseek.search).toBe(true);
  });

  it("layers user then project overrides", () => {
    const userDir = tmpDir();
    process.env.BERUNDA_CONFIG_DIR = userDir;
    fs.writeFileSync(path.join(userDir, "berunda.toml"), "[deepseek]\nmin_send_gap_s = 9\nthink = false\n");
    const proj = tmpDir();
    fs.mkdirSync(path.join(proj, ".berunda"));
    fs.writeFileSync(path.join(proj, ".berunda", "berunda.toml"), '[deepseek]\nthink = true\n[deepseek.selectors]\ninput = "css=textarea#x"\n');
    const { config, sources } = loadConfig(proj);
    expect(sources).toHaveLength(2);
    expect(config.deepseek.min_send_gap_s).toBe(9);
    expect(config.deepseek.think).toBe(true);
    expect(config.deepseek.selectors.input).toBe("css=textarea#x");
    expect(config.deepseek.selectors.send).toBe(DEFAULT_CONFIG.deepseek.selectors.send);
  });

  it("names the key on an unknown setting", () => {
    try {
      configWith({ deepseek: { thnk: true } });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(BerundaError);
      expect((err as BerundaError).configKey).toBe("deepseek.thnk");
      expect((err as BerundaError).format()).toContain("config key: deepseek.thnk");
    }
  });

  it("names the key on a wrong type", () => {
    expect(() => configWith({ handoff: { keep_last_turns: "six" } })).toThrow(/handoff.keep_last_turns/);
  });

  it("rejects a bad injection mode", () => {
    expect(() => configWith({ claude: { injection: "magic" } })).toThrow(/claude.injection/);
  });

  it("reports TOML syntax errors with the file", () => {
    const userDir = tmpDir();
    process.env.BERUNDA_CONFIG_DIR = userDir;
    fs.writeFileSync(path.join(userDir, "berunda.toml"), "[deepseek\n");
    expect(() => loadConfig(tmpDir())).toThrow(/not valid TOML/);
  });
});
