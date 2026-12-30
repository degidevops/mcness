import test from "node:test";
import assert from "node:assert/strict";
import type { SignalCluster } from "../cluster.ts";
import {
  SwarmProposalSynthesizer,
  createDefaultSwarmSynthesizer,
  buildResearcherPrompt,
  buildPlannerPrompt,
  buildReviewerPrompt,
  type SwarmAgentRunner,
} from "../strategy/propose-swarm.ts";
import { buildSynthesisPrompt } from "../strategy/prompt.ts";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CandidateProposal } from "./propose.ts";

const mockQualifyingCluster: SignalCluster = {
  signature: "test_cluster_sig",
  type: "tool_error",
  count: 3,
  first_seen: "2026-12-27T10:00:00Z",
  last_seen: "2026-12-27T10:15:00Z",
  sample_details: [
    {
      detail: {
        toolName: "bash",
        command: "node scripts/run.mjs",
        errorPreview: "ENOMEM: cannot allocate memory while opening /tmp/swarm-input.json",
      },
    },
  ],
  qualifies_for_patch: true,
};

const mockNonQualifyingCluster: SignalCluster = {
  ...mockQualifyingCluster,
  count: 1,
  qualifies_for_patch: false,
};

test("SwarmProposalSynthesizer: returns null if cluster does not qualify", async () => {
  const synth = new SwarmProposalSynthesizer();
  const res = await synth.synthesize(mockNonQualifyingCluster);
  assert.equal(res, null);
});

test("SwarmProposalSynthesizer: falls back to HeadlessPiSynthesizer when no swarm runner is provided", async () => {
  let fallbackCalled = false;
  const mockFallback: any = {
    synthesize: async () => {
      fallbackCalled = true;
      return null;
    },
  };
  const synth = new SwarmProposalSynthesizer(undefined, mockFallback);
  await synth.synthesize(mockQualifyingCluster);
  assert.equal(fallbackCalled, true);
});

test("SwarmProposalSynthesizer: executes 3-agent pipeline (Researcher -> Planner -> Reviewer) and returns verified proposal", async () => {
  const callOrder: string[] = [];
  const plannedProposal: CandidateProposal = {
    id: "cand-swarm-test",
    target_layer: "L3",
    trigger_signature: "test_cluster_sig",
    title: "Swarm-synthesized mitigation",
    description: "Fixes bash ENOMEM failure during script execution",
    changes: [
      {
        path: "evolution/artifacts/skills/bash-helper/SKILL.md",
        action: "create",
        content:
          "---\nname: bash-helper\ndescription: Handles ENOMEM failures from bash script execution\n---\n# Bash ENOMEM helper\n\nWhen the `bash` tool reports ENOMEM while running a script, inspect the failing command and the referenced `/tmp/swarm-input.json` input. Reproduce the failure with a reduced input, capture the non-zero exit code, and apply the minimal Layer 3 artifact change that avoids the memory spike before rerunning the benchmark.\n",
      },
    ],
    explanation: "Grounded in bash ENOMEM failure evidence from the cluster",
  };

  const mockRunner: SwarmAgentRunner = async (agent, prompt) => {
    callOrder.push(agent);
    if (agent === "researcher") {
      assert.match(prompt, /RESEARCHER/);
      return "Researcher assessment: bash tool fails due to missing helper skill.";
    }
    if (agent === "planner") {
      assert.match(prompt, /PLANNER/);
      return JSON.stringify(plannedProposal);
    }
    if (agent === "reviewer") {
      assert.match(prompt, /REVIEWER/);
      return JSON.stringify(plannedProposal);
    }
    throw new Error(`Unexpected agent: ${agent}`);
  };

  const synth = new SwarmProposalSynthesizer(mockRunner);
  const result = await synth.synthesize(mockQualifyingCluster);

  assert.deepEqual(callOrder, ["researcher", "planner", "reviewer"]);
  assert.notEqual(result, null);
  assert.equal(result?.id, "cand-swarm-test");
  assert.equal(result?.target_layer, "L3");
  assert.equal(result?.trigger_signature, "test_cluster_sig");
});

test("SwarmProposalSynthesizer: rejects proposal if Reviewer returns REJECTED and falls back", async () => {
  let fallbackCalled = false;
  const mockFallback: any = {
    synthesize: async () => {
      fallbackCalled = true;
      return null;
    },
  };

  const mockRunner: SwarmAgentRunner = async (agent) => {
    if (agent === "researcher") return "findings";
    if (agent === "planner") return "{}";
    if (agent === "reviewer") return "REJECTED: proposal attempts to modify Layer 1";
    return "";
  };

  const synth = new SwarmProposalSynthesizer(mockRunner, mockFallback);
  const res = await synth.synthesize(mockQualifyingCluster);
  assert.equal(res, null);
});

test("createDefaultSwarmSynthesizer: production runner invokes pi for all three roles", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mcness-swarm-pi-"));
  const logPath = join(tmp, "calls.log");
  const fakePi = join(tmp, "pi");
  const proposal: CandidateProposal = {
    id: "cand-prod-swarm",
    target_layer: "L3",
    trigger_signature: "test_cluster_sig",
    title: "Production swarm run",
    description: "Fixes bash ENOMEM failure during production script execution",
    changes: [
      {
        path: "evolution/artifacts/skills/prod-helper/SKILL.md",
        action: "create",
        content:
          "---\nname: prod-helper\ndescription: Handles ENOMEM failures during bash script execution\n---\n# Production ENOMEM helper\n\nWhen the `bash` tool reports ENOMEM while running a script, inspect the failing command and the referenced `/tmp/swarm-input.json` input. Reproduce the failure with a reduced input, capture the non-zero exit code, and apply the minimal Layer 3 artifact change that avoids the memory spike before rerunning the benchmark.\n",
      },
    ],
    explanation: "Grounded production swarm proposal for ENOMEM failure",
  };
  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const prompt = args[args.length - 1];
const role = prompt.includes("RESEARCHER agent") ? "researcher" : prompt.includes("PLANNER agent") ? "planner" : "reviewer";
fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify({ role, args }) + "\\n");
if (role === "researcher") process.stdout.write("root cause findings");
else process.stdout.write(process.env.FAKE_PI_PROPOSAL);
`,
    { mode: 0o755 },
  );

  const prevBin = process.env.MCNESS_PI_BIN;
  const prevLog = process.env.FAKE_PI_LOG;
  const prevProposal = process.env.FAKE_PI_PROPOSAL;
  process.env.MCNESS_PI_BIN = fakePi;
  process.env.FAKE_PI_LOG = logPath;
  process.env.FAKE_PI_PROPOSAL = JSON.stringify(proposal);
  try {
    const synth = createDefaultSwarmSynthesizer({
      primary: "mock/model",
      fallbacks: [],
      timeout_seconds: 5,
      extensions: ["~/.pi/agent/extensions/mcrouter/index.ts"],
    });
    const res = await synth.synthesize(mockQualifyingCluster, { root: "/tmp/root" });
    assert.equal(res?.id, "cand-prod-swarm");
    const calls = readFileSync(logPath, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { role: string; args: string[] });
    assert.deepEqual(calls.map((c) => c.role), ["researcher", "planner", "reviewer"]);
    for (const call of calls) {
      assert.ok(call.args.includes("--model"));
      assert.ok(call.args.includes("mock/model"));
      assert.ok(call.args.includes("--no-extensions"));
      assert.ok(call.args.includes("--no-session"));
      const extensionIndex = call.args.indexOf("--extension");
      assert.ok(extensionIndex >= 0);
      assert.ok(call.args[extensionIndex + 1].endsWith(".pi/agent/extensions/mcrouter/index.ts"));
    }
  } finally {
    if (prevBin !== undefined) process.env.MCNESS_PI_BIN = prevBin;
    else delete process.env.MCNESS_PI_BIN;
    if (prevLog !== undefined) process.env.FAKE_PI_LOG = prevLog;
    else delete process.env.FAKE_PI_LOG;
    if (prevProposal !== undefined) process.env.FAKE_PI_PROPOSAL = prevProposal;
    else delete process.env.FAKE_PI_PROPOSAL;
  }
});

test("SwarmProposalSynthesizer: falls back on unexpected runner exception", async () => {
  let fallbackCalled = false;
  const mockFallback: any = {
    synthesize: async () => {
      fallbackCalled = true;
      return null;
    },
  };

  const failingRunner: SwarmAgentRunner = async () => {
    throw new Error("Swarm daemon network error");
  };

  const synth = new SwarmProposalSynthesizer(failingRunner, mockFallback);
  await synth.synthesize(mockQualifyingCluster);
  assert.equal(fallbackCalled, true);
});

test("buildSynthesisPrompt: renders sample_details from real SignalCluster shape", () => {
  const prompt = buildSynthesisPrompt(mockQualifyingCluster);
  assert.match(prompt, /swarm-input\.json/);
  assert.match(prompt, /test_cluster_sig/);
});
