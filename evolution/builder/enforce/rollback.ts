import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { RegistryEntry } from "./apply.ts";

export interface RollbackResult {
  rolled_back: boolean;
  target_commit?: string;
  reverted_patch_id?: string;
  reason?: string;
}

function resolveReversibleCommit(root: string, entry: RegistryEntry): string | null {
  if (entry.git_commit) {
    try {
      const sha = execFileSync("git", ["rev-parse", "--verify", `${entry.git_commit}^{commit}`], {
        cwd: root,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      try {
        execFileSync("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { cwd: root, stdio: "ignore" });
        return sha;
      } catch {
        // Commit exists but is not on the current history (e.g. rebase-merge rewrote its SHA).
      }
    } catch {
      // Recorded commit is absent; fall back to patch metadata search.
    }
  }
  const log = execFileSync(
    "git",
    ["log", "--format=%H", "--fixed-strings", `--grep=apply patch ${entry.patch_id}`, "-1"],
    { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }
  ).trim();
  const found = log.split(/\r?\n/).find((line) => line.length > 0);
  return found ?? null;
}

export function executeRollback(reason: string, root: string = process.cwd()): RollbackResult {
  const regPath = join(root, "evolution/reports/last-known-good.json");
  if (!existsSync(regPath)) {
    return { rolled_back: false, reason: "No last-known-good registry exists to revert to" };
  }

  let list: RegistryEntry[];
  try {
    const parsed = JSON.parse(readFileSync(regPath, "utf-8"));
    if (!Array.isArray(parsed)) throw new Error("not an array");
    list = parsed as RegistryEntry[];
  } catch {
    return { rolled_back: false, reason: "Corrupted last-known-good registry" };
  }

  if (list.length === 0) {
    return { rolled_back: false, reason: "Registry is empty; no applied patch available for rollback" };
  }

  const badEntry = list.pop()!;
  try {
    const reversibleCommit = resolveReversibleCommit(root, badEntry);
    if (!reversibleCommit) throw new Error(`commit not found for patch ${badEntry.patch_id}`);
    execFileSync("git", ["revert", "--no-edit", reversibleCommit], { cwd: root, stdio: "pipe" });
    const revertCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
    writeFileSync(regPath, JSON.stringify(list, null, 2) + "\n", "utf-8");
    return { rolled_back: true, target_commit: revertCommit, reverted_patch_id: badEntry.patch_id, reason };
  } catch (err: unknown) {
    try {
      execFileSync("git", ["revert", "--abort"], { cwd: root, stdio: "ignore" });
    } catch {
      // no revert in progress
    }
    const message = err instanceof Error ? err.message : String(err);
    return { rolled_back: false, reason: `git revert failed: ${message}` };
  }
}
