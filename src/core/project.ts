import fs from "node:fs";
import path from "node:path";
import { BerundaError, errorMessage } from "./errors.js";
import { PROJECT_FILES, projectDir } from "./paths.js";

export interface ProjectPaths {
  root: string;
  dir: string;
  session: string;
  state: string;
  handoffs: string;
  details: string;
  config: string;
  reasoning: string;
}

export function projectPaths(cwd: string): ProjectPaths {
  const dir = projectDir(cwd);
  return {
    root: cwd,
    dir,
    session: path.join(dir, PROJECT_FILES.session),
    state: path.join(dir, PROJECT_FILES.state),
    handoffs: path.join(dir, PROJECT_FILES.handoffs),
    details: path.join(dir, PROJECT_FILES.details),
    config: path.join(dir, PROJECT_FILES.config),
    reasoning: path.join(dir, PROJECT_FILES.reasoning),
  };
}

/** Create .berunda/ and make sure git will ignore it. */
export function ensureProject(cwd: string): ProjectPaths {
  const p = projectPaths(cwd);
  try {
    for (const d of [p.dir, p.handoffs, p.details]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new BerundaError("project", `Cannot create ${p.dir}: ${errorMessage(err)}`, "(file permissions in the project folder)");
  }
  ensureGitignored(cwd);
  return p;
}

const IGNORE_LINE = ".berunda/";

export function isGitignored(cwd: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(path.join(cwd, ".gitignore"), "utf8");
  } catch {
    return false;
  }
  return text.split(/\r?\n/).some((l) => {
    const t = l.trim();
    return t === ".berunda" || t === ".berunda/" || t === "/.berunda" || t === "/.berunda/";
  });
}

export function ensureGitignored(cwd: string): boolean {
  if (isGitignored(cwd)) return false;
  const file = path.join(cwd, ".gitignore");
  let prefix = "";
  try {
    const existing = fs.readFileSync(file, "utf8");
    if (existing.length > 0 && !existing.endsWith("\n")) prefix = "\n";
  } catch {
    // no .gitignore yet
  }
  try {
    fs.appendFileSync(file, `${prefix}\n# BERUNDA transcript (plain-text conversation)\n${IGNORE_LINE}\n`);
  } catch (err) {
    throw new BerundaError("project", `Cannot update ${file}: ${errorMessage(err)}`, "(file permissions on .gitignore)");
  }
  return true;
}
