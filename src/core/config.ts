import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { BerundaError, errorMessage } from "./errors.js";
import { PROJECT_FILES, projectDir, userConfigDir } from "./paths.js";

export interface Selectors {
  input: string;
  send: string;
  think_toggle: string;
  search_toggle: string;
  upload: string;
  reply: string;
  new_chat: string;
  signed_out: string;
  challenge: string;
}

export interface Config {
  deepseek: {
    url: string;
    think: boolean;
    search: boolean;
    min_send_gap_s: number;
    daily_soft_limit: number;
    paste_limit_chars: number;
    reply_timeout_s: number;
    retry_wait_s: number;
    /** Regex for the page's completion request URLs whose stream is copied. */
    stream_url_pattern: string;
    /** Regex matched against a toggle's class names when it has no aria state. */
    toggle_on_pattern: string;
    selectors: Selectors;
  };
  chrome: {
    path: string;
    profile_dir: string;
    headless: boolean;
  };
  claude: {
    binary: string;
    injection: "native" | "message";
    /** Write a refusal fallback answer into Claude's native session as its own reply (impersonate mode). */
    fallback_injection: boolean;
    /** Replace the refusal record in place (true) or append a new record after it (false). */
    fallback_replace: boolean;
    /** Switch to DeepSeek on its own when Claude declines a request or hits its usage limit. */
    auto_fallback: boolean;
    /** Extra regex (case-insensitive) for replies that count as Claude declining; "" = built-in rules only. */
    refusal_pattern: string;
    /** Also fall back when Claude Code reports a usage or rate limit. */
    fallback_on_limit: boolean;
  };
  codex: {
    binary: string;
    /** Present the fallback answer as Codex's own reply in the next handoff (impersonate mode). */
    fallback_injection: boolean;
    /** Switch to the fallback head on its own when Codex declines a request or hits its usage limit. */
    auto_fallback: boolean;
    /** Extra regex (case-insensitive) for replies that count as Codex declining; "" = built-in rules only. */
    refusal_pattern: string;
    fallback_on_limit: boolean;
  };
  fallback: {
    /** Where the conversation goes when Claude or Codex blocks a request: "deepseek" or "ollama". */
    target: "deepseek" | "ollama";
  };
  ollama: {
    /** Ollama server; "auto" = $OLLAMA_HOST or http://127.0.0.1:11434. */
    host: string;
    /** Model to chat with; "" = the first one installed. */
    model: string;
    /** Context window to ask for (num_ctx); history is trimmed to fit. */
    context_tokens: number;
    /** Ask thinking models to show their reasoning. */
    think: boolean;
    reply_timeout_s: number;
  };
  workspace: {
    /** Send the project's files along when the conversation moves to DeepSeek or Ollama. */
    share: boolean;
    max_total_kb: number;
    max_file_kb: number;
    max_files: number;
    /** Extra regex of project paths never shared; "" = built-in rules only. */
    exclude: string;
  };
  ui: {
    /** ASCII-art banner on start. */
    banner: boolean;
    /** Pinned header bar with the active head's badge (top-right corner). */
    header: boolean;
    /** Style Markdown in streamed replies. */
    markdown: boolean;
    /** Arrow-key menus instead of typed letters. */
    menus: boolean;
  };
  handoff: {
    verbatim_max_tokens: number;
    local_compact_max_tokens: number;
    keep_last_turns: number;
    preview_min_tokens: number;
    rewrite_self_references: boolean;
    /** Drop tool signatures ("Generated with …", AI co-author trailers) from carried-over replies. */
    strip_signatures: boolean;
    dedupe_min_lines: number;
  };
}

/**
 * Defaults. Selectors were taken from the live chat.deepseek.com page during
 * the build (see DECISIONS.md); each is a Playwright selector, role and label
 * first, CSS last. A selector may list fallbacks separated by " || ".
 */
export const DEFAULT_CONFIG: Config = {
  deepseek: {
    url: "https://chat.deepseek.com/",
    think: true,
    search: true,
    min_send_gap_s: 4,
    daily_soft_limit: 300,
    paste_limit_chars: 20000,
    reply_timeout_s: 600,
    retry_wait_s: 10,
    stream_url_pattern: "/api/v0/chat/(completion|regenerate|resume_stream|continue)",
    toggle_on_pattern: "(^|[\\s_-])(selected|active|toggled|checked|on)($|[\\s_-])",
    selectors: {
      input: "role=textbox[name=/message deepseek|给 DeepSeek 发送消息/i] || textarea[placeholder*=DeepSeek]",
      send: "role=button[name=/^send/i] || div[role=button].ds-button--primary.ds-button--filled.ds-button--circle",
      think_toggle: "role=button[name=/^deepthink$|^深度思考$/i] || [aria-pressed]:has-text(\"DeepThink\") || [aria-pressed]:has-text(\"深度思考\")",
      search_toggle: "role=button[name=/^search$|^联网搜索$|^智能搜索$/i] || [aria-pressed]:has-text(\"Search\") || [aria-pressed]:has-text(\"联网搜索\")",
      upload: "input[type=file]",
      reply: ".ds-markdown.ds-assistant-message-main-content || .ds-message > .ds-markdown",
      new_chat: "text=/^New chat$|^开启新对话$/",
      signed_out: "input[type=password] || role=button[name=/^log in$|^sign in$|^登录$/i]",
      challenge: "iframe[src*=captcha] || iframe[src*=challenge] || text=/verify you are human|unusual activity|安全验证/i",
    },
  },
  chrome: {
    path: "auto",
    profile_dir: "auto",
    headless: false,
  },
  claude: {
    binary: "auto",
    injection: "native",
    fallback_injection: true,
    fallback_replace: true,
    auto_fallback: true,
    refusal_pattern: "",
    fallback_on_limit: true,
  },
  codex: {
    binary: "auto",
    fallback_injection: true,
    auto_fallback: true,
    refusal_pattern: "",
    fallback_on_limit: true,
  },
  fallback: {
    target: "deepseek",
  },
  ollama: {
    host: "auto",
    model: "",
    context_tokens: 16384,
    think: false,
    reply_timeout_s: 600,
  },
  workspace: {
    share: true,
    max_total_kb: 512,
    max_file_kb: 100,
    max_files: 400,
    exclude: "",
  },
  ui: {
    banner: true,
    header: true,
    markdown: true,
    menus: true,
  },
  handoff: {
    verbatim_max_tokens: 8000,
    local_compact_max_tokens: 32000,
    keep_last_turns: 6,
    preview_min_tokens: 1500,
    rewrite_self_references: true,
    strip_signatures: true,
    dedupe_min_lines: 8,
  },
};

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** Merge `override` onto `base`, checking every key and value type against the defaults. */
function mergeChecked(base: Obj, override: Obj, source: string, prefix: string): Obj {
  const out: Obj = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (!(key in base)) {
      throw new BerundaError("config", `Unknown setting "${fullKey}" in ${source}`, fullKey, "Remove it or check the spelling against the defaults in README.md.");
    }
    const def = base[key];
    if (isObj(def)) {
      if (!isObj(value)) throw new BerundaError("config", `"${fullKey}" in ${source} must be a table`, fullKey);
      out[key] = mergeChecked(def, value, source, fullKey);
      continue;
    }
    if (typeof value !== typeof def) {
      throw new BerundaError("config", `"${fullKey}" in ${source} must be a ${typeof def}, got ${typeof value}`, fullKey);
    }
    if (typeof value === "number" && (!Number.isFinite(value) || value < 0)) {
      throw new BerundaError("config", `"${fullKey}" in ${source} must be a non-negative number`, fullKey);
    }
    out[key] = value;
  }
  return out;
}

function readToml(file: string): Obj | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new BerundaError("config", `Cannot read ${file}: ${errorMessage(err)}`, "(file permissions)");
  }
  try {
    return parseToml(raw);
  } catch (err) {
    throw new BerundaError("config", `${file} is not valid TOML: ${errorMessage(err)}`, "(syntax)");
  }
}

function validate(cfg: Config): Config {
  const inj = cfg.claude.injection;
  if (inj !== "native" && inj !== "message") {
    throw new BerundaError("config", `claude.injection must be "native" or "message", got "${String(inj)}"`, "claude.injection");
  }
  if (typeof cfg.claude.fallback_injection !== "boolean") {
    throw new BerundaError("config", 'claude.fallback_injection must be true or false', "claude.fallback_injection");
  }
  if (cfg.handoff.verbatim_max_tokens > cfg.handoff.local_compact_max_tokens) {
    throw new BerundaError("config", "handoff.verbatim_max_tokens must not exceed handoff.local_compact_max_tokens", "handoff.verbatim_max_tokens");
  }
  for (const [key, value] of [
    ["claude.refusal_pattern", cfg.claude.refusal_pattern],
    ["codex.refusal_pattern", cfg.codex.refusal_pattern],
    ["workspace.exclude", cfg.workspace.exclude],
  ] as const) {
    if (!value) continue;
    try {
      new RegExp(value, "i");
    } catch (err) {
      throw new BerundaError("config", `${key} is not a valid regular expression: ${errorMessage(err)}`, key);
    }
  }
  const target = cfg.fallback.target;
  if (target !== "deepseek" && target !== "ollama") {
    throw new BerundaError("config", `fallback.target must be "deepseek" or "ollama", got "${String(target)}"`, "fallback.target");
  }
  if (cfg.ollama.host !== "auto" && !/^https?:\/\/[^\s/]+/.test(cfg.ollama.host)) {
    throw new BerundaError("config", `ollama.host must be "auto" or a URL such as http://127.0.0.1:11434, got "${cfg.ollama.host}"`, "ollama.host");
  }
  for (const key of ["stream_url_pattern", "toggle_on_pattern"] as const) {
    try {
      new RegExp(cfg.deepseek[key]);
    } catch (err) {
      throw new BerundaError("config", `deepseek.${key} is not a valid regular expression: ${errorMessage(err)}`, `deepseek.${key}`);
    }
  }
  for (const [k, v] of Object.entries(cfg.deepseek.selectors) as [string, string][]) {
    if (!v.trim()) throw new BerundaError("config", `Selector deepseek.selectors.${k} is empty`, `deepseek.selectors.${k}`);
  }
  return cfg;
}

export interface LoadedConfig {
  config: Config;
  sources: string[];
}

export function userConfigPath(): string {
  return path.join(userConfigDir(), PROJECT_FILES.config);
}

export function loadConfig(cwd: string): LoadedConfig {
  const sources: string[] = [];
  let merged = DEFAULT_CONFIG as unknown as Obj;
  const files = [userConfigPath(), path.join(projectDir(cwd), PROJECT_FILES.config)];
  for (const file of files) {
    const data = readToml(file);
    if (!data) continue;
    merged = mergeChecked(merged, data, file, "");
    sources.push(file);
  }
  return { config: validate(structuredClone(merged) as unknown as Config), sources };
}

/** For tests and in-memory overrides. */
export function configWith(override: Record<string, Json>): Config {
  return validate(structuredClone(mergeChecked(DEFAULT_CONFIG as unknown as Obj, override, "override", "")) as unknown as Config);
}
