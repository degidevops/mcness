import test from "node:test";
import assert from "node:assert/strict";
import type { SignalCluster } from "../cluster.ts";
import {
  SwarmProposalSynthesizer,
  buildResearcherPrompt,
  buildPlannerPrompt,
  buildReviewerPrompt,
  type SwarmAgentRunner,
} from "../strategy/propose-swarm.ts";
import type { CandidateProposal } from "./propose.ts";

const mockQualifyingCluster: SignalCluster = {
  signature: "test_cluster_sig",
  type: "tool_error",
  count: 3,
  first_seen: "2026-12-27T10:00:00Z",
  last_seen: "2026-12-27T10:15:00Z",
  samples: [{ detail: { toolName: "bash", errorPreview: "exit code 1" } }],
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
    description: "Fixes bash tool error",
    changes: [
      {
        path: "evolution/artifacts/skills/bash-helper/SKILL.md",
        action: "create",
        content: "---\nname: bash-helper\ndescription: Helps with bash\n---\n# Bash Helper",
      },
    ],
    explanation: "Fixes bash error root cause",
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
