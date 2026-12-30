import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { CandidateProposal } from "../strategy/propose.ts";
import { runBench, type BenchRunSummary } from "../run-bench.ts";
import { evaluateGate, type GateDecision } from "./gate.ts";
import { resolveSafePath } from "../path-safety.ts";
import { validateCandidatePolicy } from "./admit.ts";
import { validateProposalArtifacts } from "./validate-artifact.ts";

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

export async function evaluateInIsolatedWorktree(
  baselineSummary: BenchRunSummary,
  proposal: CandidateProposal,
  options: WorktreeGateOptions = {}
): Promise<WorktreeGateResult> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const noiseBand = options.noiseBand ?? 0.0;
  const branchPrefix = options.branchPrefix ?? "mcness-gate-";

  const policyReasons = [...validateCandidatePolicy(proposal), ...validateProposalArtifacts(proposal).reasons];
  if (policyReasons.length > 0) {
    return {
      decision: {
        passed: false,
        reasons: policyReasons,
        before_score: baselineSummary.overall_score,
        after_score: 0.0,
      },
      worktreeCleaned: true,
      error: policyReasons.join("; "),
    };
  }

  const uniqueId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const branchName = `${branchPrefix}${uniqueId}`;
  const worktreePath = mkdtempSync(join(tmpdir(), `mcness-wt-${uniqueId}-`));

  let worktreeCreated = false;
  let worktreeCleaned = false;
  let decision: GateDecision = {
    passed: false,
    reasons: ["Worktree gate did not complete"],
    before_score: baselineSummary.overall_score,
    after_score: 0.0,
  };
  let afterSummary: BenchRunSummary | undefined;
  let errorText: string | undefined;

  try {
    const planned: { path: string; target: string; action: string; content?: string }[] = [];
    for (const change of proposal.changes) {
      const targetPath = resolveSafePath(worktreePath, change.path);
      if (!targetPath) throw new Error(`Unsafe path rejected: ${change.path}`);
      planned.push({ path: change.path, target: targetPath, action: change.action, content: change.content });
    }

    execFileSync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: "pipe",
    });
    worktreeCreated = true;

    for (const change of planned) {
      if (change.action === "delete") {
        rmSync(change.target, { force: true });
      } else {
        mkdirSync(dirname(change.target), { recursive: true });
        writeFileSync(change.target, change.content ?? "", "utf8");
      }
    }

    afterSummary = await runBench("HEAD", worktreePath);
    decision = evaluateGate(baselineSummary, afterSummary, noiseBand, proposal);
  } catch (err) {
    errorText = String(err);
    decision = {
      passed: false,
      reasons: [`Worktree gate execution failed: ${errorText}`],
      before_score: baselineSummary.overall_score,
      after_score: 0.0,
    };
  } finally {
    if (worktreeCreated) {
      try {
        execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch {
        rmSync(worktreePath, { recursive: true, force: true });
        try {
          execFileSync("git", ["worktree", "prune"], { cwd: repoRoot, stdio: "pipe" });
        } catch {
          // best effort
        }
      }
      try {
        execFileSync("git", ["branch", "-D", branchName], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch {
        // best effort
      }
      worktreeCleaned = true;
    } else {
      rmSync(worktreePath, { recursive: true, force: true });
      worktreeCleaned = true;
    }
  }

  return { decision, afterSummary, worktreeCleaned, error: errorText };
}
