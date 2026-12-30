import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deployCandidate } from "../enforce/deploy.ts";
import { pruneArtifacts, saveUtilityRegistry, loadUtilityRegistry, type ArtifactUtilityRecord } from "../enforce/prune.ts";
import type { CandidateProposal } from "../strategy/propose.ts";

test("deployCandidate: Gate G4 simulation — deploys skills and extensions to global piAgentRoot", () => {
  const mockPiAgentRoot = mkdtempSync(join(tmpdir(), "pi-agent-root-"));
  const mockHome = mkdtempSync(join(tmpdir(), "mcness-home-"));
  const prevHome = process.env.MCNESS_HOME;
  const prevDstack = process.env.MCNESS_DSTACK_ROOT;
  process.env.MCNESS_HOME = mockHome;
  process.env.MCNESS_DSTACK_ROOT = join(mockHome, "no-dstack");

  try {
    const candidate: CandidateProposal = {
      id: "cand-deploy-1",
      target_layer: "L3",
      trigger_signature: "sig-deploy",
      title: "Deploy Skill & Extension",
      description: "Deploys multi-artifacts globally",
      changes: [
        {
          path: "evolution/artifacts/skills/auto-explain/SKILL.md",
          action: "create",
          content:
            "---\nname: auto-explain\ndescription: Explains errors\n---\n# Explainer\n\nWhen the `bash` tool exits non-zero, inspect the failing command and input file at `/tmp/explain.json`. Reproduce the error, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the fix.\n",
        },
        {
          path: "evolution/artifacts/extensions/auto-guard/index.ts",
          action: "create",
          content: "export default function(pi) {}",
        },
      ],
      explanation: "Valid multi-artifact",
    };

    const result = deployCandidate(candidate, mockPiAgentRoot);
    assert.equal(result.deployed, true);
    assert.equal(result.deployed_artifacts.length, 2);

    // Gate G4 verification: Skill exists in mock ~/.pi/agent/skills/auto-explain/SKILL.md
    const targetSkill = join(mockPiAgentRoot, "skills", "auto-explain", "SKILL.md");
    assert.ok(existsSync(targetSkill));
    assert.ok(readFileSync(targetSkill, "utf8").includes("name: auto-explain"));

    // Extension exists in mock ~/.pi/agent/extensions/auto-guard/index.ts
    const targetExt = join(mockPiAgentRoot, "extensions", "auto-guard", "index.ts");
    assert.ok(existsSync(targetExt));

    // Notification broadcast was written
    assert.ok(result.notification_file);
    assert.ok(existsSync(result.notification_file!));
    const notifContent = readFileSync(result.notification_file!, "utf8");
    assert.ok(notifContent.includes("Evolved Artifact Deployed: Deploy Skill & Extension"));
  } finally {
    if (prevHome !== undefined) process.env.MCNESS_HOME = prevHome;
    else delete process.env.MCNESS_HOME;
    if (prevDstack !== undefined) process.env.MCNESS_DSTACK_ROOT = prevDstack;
    else delete process.env.MCNESS_DSTACK_ROOT;
  }
});

test("deployCandidate: Gate G4 + dstack sync — mirrors evolved artifacts into dstack and triggers sync.sh", () => {
  const mockPiAgentRoot = mkdtempSync(join(tmpdir(), "pi-agent-root-sync-"));
  const mockDstackRoot = mkdtempSync(join(tmpdir(), "dstack-root-"));
  const mockHome = mkdtempSync(join(tmpdir(), "mcness-home-sync-"));
  const prevDstack = process.env.MCNESS_DSTACK_ROOT;
  const prevHome = process.env.MCNESS_HOME;
  process.env.MCNESS_DSTACK_ROOT = mockDstackRoot;
  process.env.MCNESS_HOME = mockHome;

  try {
    // Setup mock dstack skeleton
    mkdirSync(join(mockDstackRoot, "skills"), { recursive: true });
    mkdirSync(join(mockDstackRoot, "agents"), { recursive: true });
    mkdirSync(join(mockDstackRoot, "harnesses", "pi", "extensions"), { recursive: true });
    mkdirSync(join(mockDstackRoot, "scripts"), { recursive: true });

    // Dummy sync.sh
    const syncScriptPath = join(mockDstackRoot, "scripts", "sync.sh");
    writeFileSync(syncScriptPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const candidate: CandidateProposal = {
      id: "cand-deploy-dstack",
      target_layer: "L3",
      trigger_signature: "sig-dstack-sync",
      title: "Deploy Multi-Artifact to dstack",
      description: "Deploys to pi and mirrors into dstack",
      changes: [
        {
          path: "evolution/artifacts/skills/dstack-skill/SKILL.md",
          action: "create",
          content:
            "---\nname: dstack-skill\ndescription: Tested skill\n---\n# Content\n\nWhen the `bash` tool exits non-zero, inspect the failing command and input file at `/tmp/dstack.json`. Reproduce the error, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the fix.\n",
        },
        {
          path: "evolution/artifacts/extensions/dstack-ext/index.ts",
          action: "create",
          content: "export default function(pi) { /* dstack ext */ }",
        },
        {
          path: "evolution/artifacts/agents/dstack-agent.md",
          action: "create",
          content:
            "---\nname: dstack-agent\ndescription: Dstack integration test agent\ntools: read, grep\ntier: worker\n---\n\nYou audit dstack integration artifacts.",
        },
      ],
      explanation: "Full dstack integration test",
    };

    const result = deployCandidate(candidate, mockPiAgentRoot);
    assert.equal(result.deployed, true);
    assert.ok(result.dstack_sync?.synced);

    // Assert files mirrored into dstack repository structure
    assert.ok(existsSync(join(mockDstackRoot, "skills", "dstack-skill", "SKILL.md")));
    assert.ok(existsSync(join(mockDstackRoot, "harnesses", "pi", "extensions", "dstack-ext", "index.ts")));
    assert.ok(existsSync(join(mockDstackRoot, "agents", "dstack-agent.md")));
  } finally {
    if (prevDstack !== undefined) process.env.MCNESS_DSTACK_ROOT = prevDstack;
    else delete process.env.MCNESS_DSTACK_ROOT;
    if (prevHome !== undefined) process.env.MCNESS_HOME = prevHome;
    else delete process.env.MCNESS_HOME;
  }
});

test("deployCandidate: dstack sync mirrors deletes and passes PI_AGENT_DIR to sync.sh", () => {
  const mockPiAgentRoot = mkdtempSync(join(tmpdir(), "pi-agent-root-del-"));
  const mockDstackRoot = mkdtempSync(join(tmpdir(), "dstack-root-del-"));
  const mockHome = mkdtempSync(join(tmpdir(), "mcness-home-del-"));
  const prevDstack = process.env.MCNESS_DSTACK_ROOT;
  const prevHome = process.env.MCNESS_HOME;
  process.env.MCNESS_DSTACK_ROOT = mockDstackRoot;
  process.env.MCNESS_HOME = mockHome;

  try {
    mkdirSync(join(mockDstackRoot, "skills"), { recursive: true });
    mkdirSync(join(mockDstackRoot, "scripts"), { recursive: true });
    const syncLog = join(mockDstackRoot, "sync-env.log");
    writeFileSync(
      join(mockDstackRoot, "scripts", "sync.sh"),
      `#!/bin/sh\nprintf '%s' "$PI_AGENT_DIR" > "${syncLog}"\nexit 0\n`,
      { mode: 0o755 },
    );

    const createCandidate: CandidateProposal = {
      id: "cand-del-create",
      target_layer: "L3",
      trigger_signature: "sig-del",
      title: "Create skill",
      description: "Create then delete",
      changes: [
        {
          path: "evolution/artifacts/skills/removable/SKILL.md",
          action: "create",
          content:
            "---\nname: removable\ndescription: Removable test skill\n---\n# Removable\n\nWhen the `bash` tool exits non-zero, inspect the failing command and input file at `/tmp/removable.json`. Reproduce the error, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the fix.\n",
        },
      ],
      explanation: "create",
    };
    assert.equal(deployCandidate(createCandidate, mockPiAgentRoot).deployed, true);
    assert.ok(existsSync(join(mockDstackRoot, "skills", "removable", "SKILL.md")));
    assert.equal(readFileSync(syncLog, "utf8"), mockPiAgentRoot);

    const deleteCandidate: CandidateProposal = {
      ...createCandidate,
      id: "cand-del-delete",
      title: "Delete skill",
      changes: [
        {
          path: "evolution/artifacts/skills/removable/SKILL.md",
          action: "delete",
          content: "",
        },
      ],
    };
    const res = deployCandidate(deleteCandidate, mockPiAgentRoot);
    assert.equal(res.deployed, true);
    assert.equal(existsSync(join(mockPiAgentRoot, "skills", "removable", "SKILL.md")), false);
    assert.equal(existsSync(join(mockDstackRoot, "skills", "removable", "SKILL.md")), false);
  } finally {
    if (prevDstack !== undefined) process.env.MCNESS_DSTACK_ROOT = prevDstack;
    else delete process.env.MCNESS_DSTACK_ROOT;
    if (prevHome !== undefined) process.env.MCNESS_HOME = prevHome;
    else delete process.env.MCNESS_HOME;
  }
});

test("pruneArtifacts: decommissions artifacts with high regressions or long inactivity", () => {
  const mockPiAgentRoot = mkdtempSync(join(tmpdir(), "pi-prune-root-"));
  const registryPath = join(mockPiAgentRoot, "utility-registry.json");

  // Setup deployed dummy artifacts
  const mockSkillDir = join(mockPiAgentRoot, "skills", "faulty-skill");
  const mockExtDir = join(mockPiAgentRoot, "extensions", "stale-ext");
  mkdirSync(mockSkillDir, { recursive: true });
  mkdirSync(mockExtDir, { recursive: true });

  const initialRecords: ArtifactUtilityRecord[] = [
    {
      artifact_id: "faulty-skill",
      type: "skill",
      installed_at: new Date().toISOString(),
      invocations: 5,
      regressions_attributed: 3, // >= 2 threshold -> prune
      status: "active",
    },
    {
      artifact_id: "stale-ext",
      type: "extension",
      installed_at: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString(), // 40 days old
      invocations: 0, // unused -> prune
      regressions_attributed: 0,
      status: "active",
    },
    {
      artifact_id: "healthy-skill",
      type: "skill",
      installed_at: new Date().toISOString(),
      invocations: 10,
      regressions_attributed: 0,
      status: "active",
    },
  ];

  saveUtilityRegistry(initialRecords, registryPath);

  const pruneRes = pruneArtifacts({
    registryPath,
    piAgentRoot: mockPiAgentRoot,
    maxRegressions: 2,
    maxInactivityDays: 30,
  });

  assert.equal(pruneRes.pruned_count, 2);
  assert.ok(pruneRes.decommissioned.includes("faulty-skill"));
  assert.ok(pruneRes.decommissioned.includes("stale-ext"));

  // Check file removal
  assert.equal(existsSync(mockSkillDir), false);
  assert.equal(existsSync(mockExtDir), false);

  // Check updated registry
  const updated = loadUtilityRegistry(registryPath);
  const faulty = updated.find((r) => r.artifact_id === "faulty-skill");
  assert.equal(faulty?.status, "decommissioned");
  const healthy = updated.find((r) => r.artifact_id === "healthy-skill");
  assert.equal(healthy?.status, "active");
});

test("deployCandidate: rolls back deployed files if notification broadcast fails", () => {
  const mockPiAgentRoot = mkdtempSync(join(tmpdir(), "pi-agent-rollback-"));
  const badHome = join(mkdtempSync(join(tmpdir(), "mcness-bad-home-")), "not-a-directory");
  writeFileSync(badHome, "file");
  const prevHome = process.env.MCNESS_HOME;
  const prevDstack = process.env.MCNESS_DSTACK_ROOT;
  process.env.MCNESS_HOME = badHome;
  process.env.MCNESS_DSTACK_ROOT = join(mockPiAgentRoot, "no-dstack");

  try {
    const candidate: CandidateProposal = {
      id: "cand-deploy-rollback",
      target_layer: "L3",
      trigger_signature: "sig-rollback",
      title: "Rollback check",
      description: "Notification failure must roll back",
      changes: [
        {
          path: "evolution/artifacts/skills/rollback-skill/SKILL.md",
          action: "create",
          content:
            "---\nname: rollback-skill\ndescription: Rollback test\n---\n# Body\n\nWhen the `bash` tool exits non-zero, inspect the failing command and input file at `/tmp/rollback.json`. Reproduce the error, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the fix.\n",
        },
      ],
      explanation: "rollback test",
    };

    const result = deployCandidate(candidate, mockPiAgentRoot);
    assert.equal(result.deployed, false);
    assert.ok(result.reasons.some((r) => r.includes("Notification failed")));
    assert.equal(existsSync(join(mockPiAgentRoot, "skills", "rollback-skill", "SKILL.md")), false);
  } finally {
    if (prevHome !== undefined) process.env.MCNESS_HOME = prevHome;
    else delete process.env.MCNESS_HOME;
    if (prevDstack !== undefined) process.env.MCNESS_DSTACK_ROOT = prevDstack;
    else delete process.env.MCNESS_DSTACK_ROOT;
  }
});
