import test from "node:test";
import assert from "node:assert/strict";
import { validateSkillContent, validateExtensionSyntax, validateProposalArtifacts } from "../enforce/validate-artifact.ts";
import { runSmokeTest, type SmokeRunner } from "../enforce/smoke.ts";
import { evaluateGate } from "../enforce/gate.ts";
import type { CandidateProposal } from "../strategy/propose.ts";
import type { BenchRunSummary } from "../run-bench.ts";

const dummyBenchSummary: BenchRunSummary = {
  timestamp: new Date().toISOString(),
  git_ref: "HEAD",
  total_tasks: 5,
  passed_tasks: 5,
  pass_rate: 1.0,
  overall_score: 1.0,
  results: [
    { id: "task1", category: "suite", pass: true, score: 1.0 },
    { id: "task2", category: "suite", pass: true, score: 1.0 },
  ],
};

test("validateSkillContent: valid frontmatter passes", () => {
  const content = `---
name: my-skill
description: Solves common issues
---
# Instructions

When the \`bash\` tool exits non-zero, inspect the failing command and verify the input file at \`/tmp/example.json\`. Reproduce the error, apply the minimal Layer 3 artifact change, and rerun the benchmark task to confirm the failure is resolved. Record the exit code and verification output.
`;
  const res = validateSkillContent(content, "evolution/artifacts/skills/my-skill/SKILL.md");
  assert.equal(res.valid, true);
  assert.equal(res.reasons.length, 0);
});

test("validateSkillContent: missing name or description fails", () => {
  const noName = `---
description: Solves common issues
---
`;
  assert.equal(validateSkillContent(noName, "SKILL.md").valid, false);

  const noDesc = `---
name: my-skill
---
`;
  assert.equal(validateSkillContent(noDesc, "SKILL.md").valid, false);

  const noFrontmatter = `# Title without frontmatter`;
  assert.equal(validateSkillContent(noFrontmatter, "SKILL.md").valid, false);
});

test("validateProposalArtifacts: validates swarm agent specs correctly", () => {
  const validAgentProposal: CandidateProposal = {
    id: "cand-swarm-agent-valid",
    target_layer: "L3",
    trigger_signature: "sig",
    title: "Add swarm agent",
    description: "New agent role",
    changes: [
      {
        path: "evolution/artifacts/agents/code-reviewer.md",
        action: "create",
        content:
          "---\nname: code-reviewer\ndescription: Reviews code for race conditions\ntier: worker\n---\n\nYou review code for race conditions and safety invariants.",
      },
    ],
    explanation: "New role",
  };
  assert.equal(validateProposalArtifacts(validAgentProposal).valid, true);

  const invalidAgentProposal: CandidateProposal = {
    ...validAgentProposal,
    id: "cand-swarm-agent-invalid",
    changes: [
      {
        path: "evolution/artifacts/agents/bad-reviewer.md",
        action: "create",
        content: "short",
      },
    ],
  };
  assert.equal(validateProposalArtifacts(invalidAgentProposal).valid, false);

  const missingDescription = {
    ...validAgentProposal,
    id: "cand-swarm-agent-no-desc",
    changes: [
      {
        path: "evolution/artifacts/agents/code-reviewer.md",
        action: "create" as const,
        content: "---\nname: code-reviewer\n---\n\nBody only.",
      },
    ],
  };
  assert.equal(validateProposalArtifacts(missingDescription).valid, false);

  const nonMarkdownAgent = {
    ...validAgentProposal,
    id: "cand-swarm-agent-json",
    changes: [
      {
        path: "evolution/artifacts/agents/code-reviewer.json",
        action: "create" as const,
        content: JSON.stringify({ name: "code-reviewer" }),
      },
    ],
  };
  assert.equal(validateProposalArtifacts(nonMarkdownAgent).valid, false);
});

test("validateExtensionSyntax: valid JS passes and invalid syntax fails", () => {
  const valid = `export default function(pi) { pi.on("session_start", () => {}); }`;
  assert.equal(validateExtensionSyntax(valid, "ext.js").valid, true);

  const invalid = `export default function(pi) { if (unclosed`;
  assert.equal(validateExtensionSyntax(invalid, "ext.js").valid, false);
});

test("runSmokeTest: passes when candidate has no extensions or skills (e.g. rule update)", () => {
  const cand: CandidateProposal = {
    id: "cand-rule-1",
    target_layer: "L3",
    trigger_signature: "sig",
    title: "Rule update",
    description: "desc",
    changes: [
      {
        path: "AGENTS.md",
        action: "modify",
        content: "# AGENTS.md",
      },
    ],
    explanation: "exp",
  };
  const res = runSmokeTest(cand);
  assert.equal(res.passed, true);
  assert.ok(res.reasons[0].includes("No extension or skill changes"));
});

test("runSmokeTest: Gate G3 simulation — rejects extension that crashes in sandbox", () => {
  const crashingExtCandidate: CandidateProposal = {
    id: "cand-ext-crash",
    target_layer: "L3",
    trigger_signature: "sig-crash",
    title: "Crashing Extension",
    description: "Crashes on load",
    changes: [
      {
        path: "evolution/artifacts/extensions/crash-ext/index.ts",
        action: "create",
        content: `throw new Error("Instant crash on load!");`,
      },
    ],
    explanation: "should be rejected",
  };

  const mockCrashingRunner: SmokeRunner = () => ({
    status: 1,
    stdout: "",
    stderr: "Error: Instant crash on load!",
  });

  const res = runSmokeTest(crashingExtCandidate, mockCrashingRunner);
  assert.equal(res.passed, false);
  assert.ok(res.reasons[0].includes("Runtime verification failed for extension"));
});

test("runSmokeTest: Gate G3 simulation — rejects skill that fails runtime discovery/loading", () => {
  const crashingSkillCandidate: CandidateProposal = {
    id: "cand-skill-crash",
    target_layer: "L3",
    trigger_signature: "sig-skill-crash",
    title: "Crashing Skill",
    description: "Fails runtime parse",
    changes: [
      {
        path: "evolution/artifacts/skills/broken/SKILL.md",
        action: "create",
        content: `---\nname: broken\ndescription: Broken skill runtime\n---\n# Broken runtime check\n\nWhen the \`bash\` tool exits non-zero, inspect the command and the input file at \`/tmp/broken.json\`. Reproduce the failure, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the result.`,
      },
    ],
    explanation: "should be rejected",
  };

  const mockCrashingRunner: SmokeRunner = () => ({
    status: 1,
    stdout: "",
    stderr: "Failed to parse skill frontmatter",
  });

  const res = runSmokeTest(crashingSkillCandidate, mockCrashingRunner);
  assert.equal(res.passed, false);
  assert.ok(res.reasons[0].includes("Runtime verification failed for skill"));
});

test("evaluateGate: integrates artifact validation and smoke test", () => {
  const validCand: CandidateProposal = {
    id: "cand-ok",
    target_layer: "L3",
    trigger_signature: "sig",
    title: "Valid Skill",
    description: "ok",
    changes: [
      {
        path: "evolution/artifacts/skills/valid/SKILL.md",
        action: "create",
        content:
          "---\nname: valid\ndescription: valid desc\n---\n# Valid skill\n\nWhen the `bash` tool exits non-zero, inspect the failing command and the input file at `/tmp/valid.json`. Reproduce the failure, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the result.",
      },
    ],
    explanation: "ok",
  };

  const gateOk = evaluateGate(dummyBenchSummary, dummyBenchSummary, 0.0, validCand);
  assert.equal(gateOk.passed, true);

  const invalidCand: CandidateProposal = {
    id: "cand-bad",
    target_layer: "L3",
    trigger_signature: "sig",
    title: "Invalid Skill",
    description: "bad",
    changes: [
      {
        path: "evolution/artifacts/skills/bad/SKILL.md",
        action: "create",
        content: "No frontmatter",
      },
    ],
    explanation: "bad",
  };

  const gateBad = evaluateGate(dummyBenchSummary, dummyBenchSummary, 0.0, invalidCand);
  assert.equal(gateBad.passed, false);
  assert.ok(gateBad.reasons.some((r) => r.includes("missing YAML frontmatter")));
});

test("validateSkillContent: rejects thin or generic boilerplate skill bodies", () => {
  const thin = validateSkillContent(
    "---\nname: thin-skill\ndescription: Thin skill body\n---\n# Thin\n",
    "evolution/artifacts/skills/thin/SKILL.md"
  );
  assert.equal(thin.valid, false);
  assert.ok(thin.reasons.some((r) => r.includes("too thin")));

  const generic = validateSkillContent(
    "---\nname: generic-skill\ndescription: Generic mitigation skill\n---\n# Auto-Generated Mitigation Guidance\n\nWhen signature `sig` repeats, investigate the exact failed operation. Reproduce it, identify the root cause, apply the smallest Layer 3 correction, and rerun the full benchmark gate. This guidance is intentionally long enough to exceed one hundred and sixty characters while remaining generic.\n",
    "evolution/artifacts/skills/generic/SKILL.md"
  );
  assert.equal(generic.valid, false);
  assert.ok(generic.reasons.some((r) => r.includes("generic boilerplate")));
});
