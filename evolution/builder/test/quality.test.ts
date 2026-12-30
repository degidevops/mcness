import test from "node:test";
import assert from "node:assert/strict";
import type { SignalCluster } from "../cluster.ts";
import type { CandidateProposal } from "../strategy/propose.ts";
import { extractClusterEvidenceTokens, validateProposalQuality } from "../strategy/quality.ts";

function cluster(detail: unknown): SignalCluster {
  return {
    signature: "sig_deno_enoent",
    type: "tool_error",
    count: 3,
    first_seen: "2026-12-30T10:00:00Z",
    last_seen: "2026-12-30T10:05:00Z",
    sample_details: [{ detail }],
    qualifies_for_patch: true,
  };
}

test("quality gate: rejects auto-generated generic mitigation template", () => {
  const generic: CandidateProposal = {
    id: "cand-generic",
    target_layer: "L3",
    trigger_signature: "sig_deno_enoent",
    title: "Automated mitigation for repeated failure",
    description: "Auto-generated mitigation guidance for repeated signature",
    changes: [
      {
        path: "evolution/artifacts/skills/mcness-mitigation-sig/SKILL.md",
        action: "create",
        content:
          "---\nname: mcness-mitigation-sig\ndescription: Auto-generated mitigation guidance\n---\n# Auto-Generated Mitigation Guidance\n\n## When to use\nWhen signature `sig_deno_enoent` repeats, inspect the failure details and apply a minimal Layer 3 mitigation.\n\n## Steps\n1. Investigate the exact failed operation.\n2. Reproduce it, identify the root cause.\n3. Apply the smallest Layer 3 correction.\n4. Rerun the full benchmark gate.\n",
      },
    ],
    explanation: "Generic auto-generated guidance for the repeated signature",
  };
  const c = cluster({
    toolName: "bash",
    command: "node scripts/check.mjs",
    errorPreview: "ENOENT: no such file or directory, open '/tmp/data/input.json'",
  });
  const res = validateProposalQuality(generic, c);
  assert.equal(res.valid, false);
  assert.ok(res.reasons.some((r) => r.includes("generic boilerplate")));
});

test("quality gate: accepts grounded skill with concrete evidence and verification steps", () => {
  const c = cluster({
    toolName: "bash",
    command: "node scripts/check.mjs",
    errorPreview: "ENOENT: no such file or directory, open '/tmp/data/input.json'",
  });
  const tokens = extractClusterEvidenceTokens(c);
  assert.ok(tokens.includes("enoent"));

  const grounded: CandidateProposal = {
    id: "cand-grounded",
    target_layer: "L3",
    trigger_signature: "sig_deno_enoent",
    title: "Add guard for missing input file",
    description: "Detects ENOENT before launching the check script",
    changes: [
      {
        path: "evolution/artifacts/skills/check-input-guard/SKILL.md",
        action: "create",
        content:
          "---\nname: check-input-guard\ndescription: Detects missing input files before running the check script\n---\n# Check input guard\n\nWhen `node scripts/check.mjs` fails with `ENOENT` for `/tmp/data/input.json`, verify the file exists before rerunning. Create the parent directory, restore the expected input file, and rerun `node scripts/check.mjs` to confirm the exit code is zero. Record the verification output before deploying the artifact.\n",
      },
    ],
    explanation: "Grounded in the ENOENT failure for /tmp/data/input.json",
  };
  const res = validateProposalQuality(grounded, c);
  assert.equal(res.valid, true, res.reasons.join("; "));
});

test("quality gate: rejects cluster with no concrete actionable evidence", () => {
  const c = cluster({ err: "repeated tool failure" });
  assert.deepEqual(extractClusterEvidenceTokens(c), []);
  const proposal: CandidateProposal = {
    id: "cand-unbacked",
    target_layer: "L3",
    trigger_signature: "sig_deno_enoent",
    title: "Fix repeated tool failure",
    description: "Claims to fix a repeated tool failure without evidence",
    changes: [
      {
        path: "evolution/artifacts/skills/empty-evidence/SKILL.md",
        action: "create",
        content:
          "---\nname: empty-evidence\ndescription: Handles repeated tool failures\n---\n# Repeated failure handling\n\nWhen the `bash` tool reports a repeated failure, inspect the command at `/tmp/unknown.json`, reproduce the error, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the result.\n",
      },
    ],
    explanation: "Attempts to fix failure without any concrete cluster evidence token",
  };
  const res = validateProposalQuality(proposal, c);
  assert.equal(res.valid, false);
  assert.ok(res.reasons.some((r) => r.includes("no concrete actionable evidence")));
});
