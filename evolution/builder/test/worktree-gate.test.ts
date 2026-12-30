import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { evaluateInIsolatedWorktree } from "../enforce/worktree-gate.ts";
import type { CandidateProposal } from "../strategy/propose.ts";
import type { BenchRunSummary } from "../run-bench.ts";

const dummyBaseline: BenchRunSummary = {
  timestamp: new Date().toISOString(),
  git_ref: "HEAD",
  total_tasks: 1,
  passed_tasks: 1,
  pass_rate: 1.0,
  overall_score: 1.0,
  results: [
    {
      id: "suite-hm-01-agents-ratchet",
      category: "suite",
      pass: true,
      score: 1.0,
    },
  ],
};

test("evaluateInIsolatedWorktree: evaluates candidate in worktree and cleans up cleanly", async () => {
  const proposal: CandidateProposal = {
    id: "cand-wt-test",
    target_layer: "L3",
    trigger_signature: "sig_wt",
    title: "Isolated worktree candidate",
    description: "Tests worktree isolation",
    changes: [
      {
        path: "evolution/artifacts/skills/test-wt-skill/SKILL.md",
        action: "create",
        content:
          "---\nname: test-wt-skill\ndescription: A temporary test skill\n---\n# Test\n\nWhen the `bash` tool exits non-zero, inspect the failing command and input file at `/tmp/worktree.json`. Reproduce the error, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the fix.",
      },
    ],
    explanation: "Testing worktree isolation",
  };

  const initialBranchList = execFileSync("git", ["branch"], { encoding: "utf8" });
  const initialWorktrees = execFileSync("git", ["worktree", "list"], { encoding: "utf8" });

  const result = await evaluateInIsolatedWorktree(dummyBaseline, proposal);

  // Assert decision was evaluated
  assert.equal(typeof result.decision.passed, "boolean");

  // Zero Residue Assertions:
  // 1. The target file should NOT exist in the host workspace
  assert.equal(existsSync("evolution/artifacts/skills/test-wt-skill/SKILL.md"), false);

  // 2. Scratch branch must be pruned
  const afterBranchList = execFileSync("git", ["branch"], { encoding: "utf8" });
  assert.equal(afterBranchList.includes("mcness-gate-"), false);

  // 3. Worktree list must be back to original
  const afterWorktrees = execFileSync("git", ["worktree", "list"], { encoding: "utf8" });
  assert.equal(afterWorktrees.trim().split("\n").length, initialWorktrees.trim().split("\n").length);
});
