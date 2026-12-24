import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "cross-spawn";
import type { Config } from "../core/config.js";

/**
 * A text snapshot of the project folder, so the chat heads (DeepSeek in the
 * browser, a local Ollama model) see the same code Claude and Codex work on.
 *
 * Files come from `git ls-files` (tracked plus untracked-but-not-ignored) when
 * the folder is a git repository, else from a walk that skips the usual build
 * and dependency folders. Secrets never go: env files, keys, credential and
 * token files are skipped by name, files holding a private key are skipped by
 * content, and token-shaped strings are masked. Binary and oversized files are
 * listed but not included.
 */

export interface SnapshotOptions {
  maxTotalBytes: number;
  maxFileBytes: number;
  maxFiles: number;
  exclude?: RegExp;
}

export interface Snapshot {
  /** The Markdown document. */
  text: string;
  /** Hash of the document: unchanged files give the same hash. */
  hash: string;
  /** Files whose contents are included. */
  included: number;
  /** Files listed in the layout. */
  listed: number;
  skipped: { secret: number; binary: number; large: number; budget: number };
}

export function snapshotOptions(cfg: Config, budgetBytes?: number): SnapshotOptions {
  const w = cfg.workspace;
  return {
    maxTotalBytes: Math.min(w.max_total_kb * 1024, budgetBytes ?? Infinity),
    maxFileBytes: w.max_file_kb * 1024,
    maxFiles: w.max_files,
    ...(w.exclude ? { exclude: new RegExp(w.exclude, "i") } : {}),
  };
}

const SKIP_DIRS = new Set([".git", ".berunda", "node_modules", "dist", "build", "out", "target", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".tox", ".gradle", ".idea", ".cache", "coverage", "vendor", ".terraform", ".DS_Store"]);

/** File names that hold secrets or credentials. Matched against the base name. */
const SECRET_NAMES = [
  /^\.env(?!\.(?:example|sample|template|dist)$)(?:\..*)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|asc|gpg|ovpn|tfstate(?:\.backup)?)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^(?:\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|\.dockercfg|auth\.json|credentials(?:\.[\w-]+)?|secrets?(?:\.[\w-]+)?|.*service[-_]account.*\.json|.*[-_]credentials?\.json|terraform\.tfvars)$/i,
];
/** Folders whose contents are always private. */
const SECRET_DIRS = /(^|\/)(?:\.ssh|\.aws|\.gnupg|\.docker|\.kube|\.codex|\.claude)(\/|$)/i;

const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|bmp|ico|icns|tiff?|psd|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|o|a|so|dylib|dll|exe|bin|wasm|woff2?|ttf|otf|eot|mp[34]|mov|avi|mkv|wav|flac|ogg|webm|sqlite3?|db|pyc|lockb|node)$/i;

const PRIVATE_KEY = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/;
/** Token shapes masked wherever they appear. */
const TOKENS: RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

export function isSecretPath(rel: string): boolean {
  const base = rel.split("/").at(-1) ?? rel;
  return SECRET_DIRS.test(rel) || SECRET_NAMES.some((re) => re.test(base));
}

export function maskTokens(text: string): string {
  let out = text;
  for (const re of TOKENS) out = out.replace(re, "[redacted]");
  return out;
}

function gitFiles(root: string): string[] | null {
  const r = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  return r.stdout.split("\0").filter(Boolean);
}

function walk(root: string, limit: number): string[] {
  const out: string[] = [];
  const visit = (dir: string, rel: string): void => {
    if (out.length >= limit * 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) visit(path.join(dir, e.name), r);
      } else if (e.isFile()) {
        out.push(r);
      }
    }
  };
  visit(root, "");
  return out;
}

/** Project files, relative with forward slashes, sorted. */
export function listProjectFiles(root: string, maxFiles: number): string[] {
  const files = (gitFiles(root) ?? walk(root, maxFiles)).filter((f) => !f.split("/").some((part) => SKIP_DIRS.has(part)));
  return [...new Set(files)].sort((a, b) => a.localeCompare(b));
}

const LANG: Record<string, string> = {
  ts: "ts", tsx: "tsx", js: "js", mjs: "js", cjs: "js", jsx: "jsx", py: "python", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", swift: "swift",
  c: "c", h: "c", cpp: "cpp", hpp: "cpp", cs: "csharp", php: "php", sh: "sh", bash: "bash", zsh: "zsh", ps1: "powershell", sql: "sql", html: "html", css: "css",
  scss: "scss", json: "json", yml: "yaml", yaml: "yaml", toml: "toml", md: "markdown", xml: "xml", vue: "vue", svelte: "svelte", dart: "dart", lua: "lua",
};

function fence(body: string): string {
  let n = 3;
  while (body.includes("`".repeat(n))) n++;
  return "`".repeat(n);
}

/** An indented tree of the listed paths. */
function layout(files: string[]): string {
  const lines: string[] = [];
  let prev: string[] = [];
  for (const f of files) {
    const parts = f.split("/");
    let common = 0;
    while (common < parts.length - 1 && common < prev.length - 1 && parts[common] === prev[common]) common++;
    for (let i = common; i < parts.length; i++) lines.push(`${"  ".repeat(i)}${parts[i] ?? ""}${i < parts.length - 1 ? "/" : ""}`);
    prev = parts;
  }
  return lines.join("\n");
}

/** Build the snapshot of `root`. */
export function snapshotProject(root: string, opts: SnapshotOptions): Snapshot {
  const skipped = { secret: 0, binary: 0, large: 0, budget: 0 };
  const all = listProjectFiles(root, opts.maxFiles);
  const listed: string[] = [];
  for (const f of all) {
    if (isSecretPath(f) || opts.exclude?.test(f)) {
      skipped.secret++;
      continue;
    }
    listed.push(f);
  }
  const shown = listed.slice(0, opts.maxFiles);
  const sections: string[] = [];
  const left: string[] = [];
  let used = 0;
  let included = 0;
  for (const f of shown) {
    const abs = path.join(root, ...f.split("/"));
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (BINARY_EXT.test(f)) {
      skipped.binary++;
      continue;
    }
    if (st.size > opts.maxFileBytes) {
      skipped.large++;
      left.push(`${f} (${Math.round(st.size / 1024)} KB, too large)`);
      continue;
    }
    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.subarray(0, 8000).includes(0)) {
      skipped.binary++;
      continue;
    }
    const raw = buf.toString("utf8");
    if (PRIVATE_KEY.test(raw)) {
      skipped.secret++;
      continue;
    }
    const body = maskTokens(raw).replace(/\r\n/g, "\n").replace(/\n?$/, "\n");
    const f3 = fence(body);
    const ext = f.split(".").at(-1)?.toLowerCase() ?? "";
    const section = `### ${f}\n\n${f3}${LANG[ext] ?? ""}\n${body}${f3}\n`;
    if (used + section.length > opts.maxTotalBytes) {
      skipped.budget++;
      left.push(f);
      continue;
    }
    used += section.length;
    included++;
    sections.push(section);
  }
  const name = path.basename(root);
  const parts = [
    `# Project files: ${name}`,
    "",
    `The current state of our project folder: ${included} of ${shown.length} files in full.`,
    "",
    "## Layout",
    "",
    "```text",
    layout(shown) || "(empty)",
    "```",
    "",
    "## Files",
    "",
    ...sections,
  ];
  if (left.length) parts.push("## Not included", "", ...left.map((f) => `- ${f}`), "");
  if (listed.length > shown.length) parts.push(`(${listed.length - shown.length} more files not listed)`, "");
  const text = parts.join("\n");
  return { text, hash: crypto.createHash("sha256").update(text).digest("hex").slice(0, 16), included, listed: shown.length, skipped };
}
