import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { applyPatchCommit } from "../enforce/apply.ts";
import { executeRollback } from "../enforce/rollback.ts";
import type { CandidateProposal } from "../strategy/propose.ts";

function initRepo(): { root: string; head: string } {
  const root = mkdtempSync(join(tmpdir(), "apply-rollback-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  writeFileSync(join(root, "AGENTS.md"), "# Agents\noriginal\n");
  execFileSync("git", ["add", "AGENTS.md"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
  return { root, head };
}

test("applyPatchCommit: rolls back files and commit when LKG registry is corrupt", () => {
  const { root, head } = initRepo();
  mkdirSync(join(root, "evolution", "reports"), { recursive: true });
  writeFileSync(join(root, "evolution", "reports", "last-known-good.json"), JSON.stringify({ broken: true }));

  const candidate: CandidateProposal = {
    id: "cand-apply-fail",
    target_layer: "L3",
    trigger_signature: "sig",
    title: "Patch that fails registry update",
    description: "Should roll back cleanly",
    changes: [{ path: "AGENTS.md", action: "modify", content: "# Agents\nchanged\n" }],
    explanation: "rollback test",
  };

  const result = applyPatchCommit(
    candidate,
    { passed: true, reasons: [], before_score: 1, after_score: 1 },
    root
  );
  assert.equal(result.success, false);
  assert.equal(existsSync(join(root, ".git")), true);
  const currentHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
  assert.equal(currentHead, head, "failed apply must not leave an orphan commit");
  assert.equal(readFileSync(join(root, "AGENTS.md"), "utf-8"), "# Agents\noriginal\n");
});

test("executeRollback: resolves patch commit by metadata after rebase rewrites its SHA", () => {
  const { root } = initRepo();
  const candidate: CandidateProposal = {
    id: "cand-rollback-rebased",
    target_layer: "L3",
    trigger_signature: "sig",
    title: "Patch later reverted",
    description: "Should be revertable after SHA rewrite",
    changes: [{ path: "AGENTS.md", action: "modify", content: "# Agents\nchanged\n" }],
    explanation: "rollback fallback test",
  };
  const applied = applyPatchCommit(
    candidate,
    { passed: true, reasons: [], before_score: 1, after_score: 1 },
    root
  );
  assert.equal(applied.success, true, applied.error);

  execFileSync("git", ["commit", "--amend", "--no-edit", "-q"], {
    cwd: root,
    env: { ...process.env, GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" },
  });
  const rewrittenHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();
  assert.notEqual(rewrittenHead, applied.commitHash, "amend must rewrite the recorded commit SHA");

  const result = executeRollback("rebase rewrote patch SHA", root);
  assert.equal(result.rolled_back, true, result.reason);
  assert.equal(result.reverted_patch_id, candidate.id);
  assert.equal(readFileSync(join(root, "AGENTS.md"), "utf-8"), "# Agents\noriginal\n");
  assert.deepEqual(JSON.parse(readFileSync(join(root, "evolution/reports/last-known-good.json"), "utf-8")), []);
});
