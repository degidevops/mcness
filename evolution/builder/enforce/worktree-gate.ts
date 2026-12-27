import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { CandidateProposal } from "../strategy/propose.ts";
import { runBench, type BenchRunSummary } from "../run-bench.ts";
import { evaluateGate, type GateDecision } from "./gate.ts";

export interface WorktreeGateOptions {
  repoRoot?: string;
  noiseBand?: number;
  branchPrefix?: string;
}

export interface WorktreeGateResult {
  decision: GateDecision;
  afterSummary?: BenchRunSummary;
  worktreeCleaned: boolean;
  error?: string;
}

/**
 * Executes evaluation of a candidate proposal inside an isolated git worktree.
 * Guarantees zero residue in operator's active working directory.
 */
export async function evaluateInIsolatedWorktree(
  baselineSummary: BenchRunSummary,
  proposal: CandidateProposal,
  options: WorktreeGateOptions = {}
): Promise<WorktreeGateResult> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const noiseBand = options.noiseBand ?? 0.0;
  const branchPrefix = options.branchPrefix ?? "mcness-gate-";
  const uniqueId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const branchName = `${branchPrefix}${uniqueId}`;
  const worktreePath = mkdtempSync(join(tmpdir(), `mcness-wt-${uniqueId}-`));

  let worktreeCreated = false;
  let worktreeCleaned = false;

  try {
    // 1. Create isolated git worktree on a detached/new branch
    execFileSync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: "pipe",
    });
    worktreeCreated = true;

    // 2. Apply candidate proposal changes inside the worktree
    for (const change of proposal.changes) {
      const targetPath = join(worktreePath, change.path);
      if (change.action === "delete") {
        rmSync(targetPath, { force: true });
      } else {
        mkdirSync(dirname(targetPath), { recursive: true });
        writeFileSync(targetPath, change.content ?? "", "utf8");
      }
    }

    // 3. Run benchmark suite in isolated worktree directory
    const prevCwd = process.cwd();
    process.chdir(worktreePath);
    let afterSummary: BenchRunSummary;
    try {
      afterSummary = await runBench("HEAD");
    } finally {
      process.chdir(prevCwd);
    }

    // 4. Evaluate gate metrics against baseline
    const decision = evaluateGate(baselineSummary, afterSummary, noiseBand, proposal);

    return {
      decision,
      afterSummary,
      worktreeCleaned: false, // will be cleaned in finally
    };
  } catch (err) {
    return {
      decision: {
        passed: false,
        reasons: [`Worktree gate execution failed: ${String(err)}`],
        before_score: baselineSummary.overall_score,
        after_score: 0.0,
      },
      worktreeCleaned: false,
      error: String(err),
    };
  } finally {
    // Zero Residue Guarantee: remove worktree and delete gate scratch branch
    if (worktreeCreated) {
      try {
        execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch {
        // Fallback cleanup if git worktree remove encounters lock
        rmSync(worktreePath, { recursive: true, force: true });
        try {
          execFileSync("git", ["worktree", "prune"], { cwd: repoRoot, stdio: "pipe" });
        } catch {}
      }

      try {
        execFileSync("git", ["branch", "-D", branchName], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch {}

      worktreeCleaned = true;
    } else {
      rmSync(worktreePath, { recursive: true, force: true });
      worktreeCleaned = true;
    }
  }
}
