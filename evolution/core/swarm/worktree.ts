import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface WorktreeHandle {
  dir: string;
  repoDir: string;
  baseRef: string;
  branch?: string;
}

export class SwarmScopeError extends Error {}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function createWorktree(options: {
  repoDir: string;
  baseRef?: string;
  dir?: string;
  branch?: string;
}): WorktreeHandle {
  const baseRef = options.baseRef ?? "HEAD";
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "mcness-swarm-wt-"));
  if (existsSync(join(dir, ".git")) || existsSync(join(dir, "HEAD"))) {
    throw new Error(`worktree path already exists: ${dir}`);
  }
  const args = ["worktree", "add"];
  if (options.branch) args.push("-b", options.branch);
  else args.push("--detach");
  args.push(dir, baseRef);
  git(args, options.repoDir);
  return { dir, repoDir: options.repoDir, baseRef, ...(options.branch ? { branch: options.branch } : {}) };
}

export function removeWorktree(handle: WorktreeHandle): void {
  try {
    git(["worktree", "remove", "--force", handle.dir], handle.repoDir);
  } catch {
    if (existsSync(handle.dir)) rmSync(handle.dir, { recursive: true, force: true });
    try {
      git(["worktree", "prune"], handle.repoDir);
    } catch {
      // Best-effort cleanup.
    }
  }
  if (handle.branch) {
    try {
      git(["branch", "-D", handle.branch], handle.repoDir);
    } catch {
      // Branch may already be removed.
    }
  }
}

export function listChangedFiles(dir: string): string[] {
  const output = execFileSync("git", ["status", "--porcelain"], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const files = new Set<string>();
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const raw = line.slice(3).trim();
    const renamed = raw.includes(" -> ") ? raw.slice(raw.indexOf(" -> ") + 4) : raw;
    const path = renamed.replace(/^"|"$/g, "");
    if (path) files.add(path);
  }
  return Array.from(files).sort();
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        source += ".*";
        index += 1;
        if (pattern[index + 1] === "/") index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

export function matchesScope(file: string, patterns: string[]): boolean {
  if (patterns.length === 0) return true;
  const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return patterns.some((pattern) => {
    const clean = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
    if (clean.endsWith("/**")) {
      const prefix = clean.slice(0, -3);
      return normalized === prefix || normalized.startsWith(`${prefix}/`);
    }
    return globToRegExp(clean).test(normalized);
  });
}

export function assertFilesInScope(files: string[], patterns: string[]): void {
  if (patterns.length === 0) return;
  const violations = files.filter((file) => !matchesScope(file, patterns));
  if (violations.length > 0) {
    throw new SwarmScopeError(`files outside task scope: ${violations.join(", ")}`);
  }
}
