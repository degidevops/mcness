import { execFileSync } from "node:child_process";
import type { SignalCluster } from "../cluster.ts";
import type { CandidateProposal } from "./propose.ts";
import type { ProposalSynthesizer } from "./synthesizer-interface.ts";
import { HeadlessPiSynthesizer, extractProposalJson, type ModelsConfig, loadModelsConfig } from "./propose-llm.ts";

const MAX_SWARM_TIMEOUT_MS = 180_000;

/** Production Pi-backed runner for one swarm role turn. */
export function createDefaultSwarmAgentRunner(config: ModelsConfig = loadModelsConfig()): SwarmAgentRunner {
  const model = config.primary;
  return async (_agent, prompt, timeoutMs) => {
    const bin = process.env.MCNESS_PI_BIN || process.env.PI_SWARM_PI_BIN || "pi";
    const timeout = Math.max(1, Math.min(timeoutMs || MAX_SWARM_TIMEOUT_MS, MAX_SWARM_TIMEOUT_MS));
    return execFileSync(bin, ["-p", "--model", model, "--no-extensions", prompt], {
      encoding: "utf8",
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
  };
}

/** Production 3-role swarm synthesizer with automatic Headless fallback. */
export function createDefaultSwarmSynthesizer(
  config: ModelsConfig = loadModelsConfig(),
): SwarmProposalSynthesizer {
  return new SwarmProposalSynthesizer(createDefaultSwarmAgentRunner(config), undefined, config);
}

export interface SwarmAgentRunner {
  (agent: "researcher" | "planner" | "reviewer", prompt: string, timeoutMs: number): Promise<string>;
}

/**
 * Builds the Researcher prompt: analyze failure cluster and extract durable root causes and target paths.
 */
export function buildResearcherPrompt(cluster: SignalCluster, context?: Record<string, unknown>): string {
  return `You are the RESEARCHER agent in the mcness self-evolution swarm.
Your mission is to analyze this friction cluster from the signal ledger and identify durable root-cause lessons (as in skills/reflect):
- Separate durable systemic causes from ephemeral one-off quirks.
- Identify the exact files in Layer 3 (skills, AGENTS.md rules, or extensions) that are failing or missing.
- Note any swarm context (agents, tools, worktrees) present in the signal details.

Cluster:
- Signature: ${cluster.signature}
- Type: ${cluster.type}
- Count: ${cluster.count}
- Samples: ${JSON.stringify((cluster.sample_details ?? (cluster as { samples?: Array<Record<string, unknown>> }).samples ?? []).slice(0, 3), null, 2)}
${context ? `- Context: ${JSON.stringify(context, null, 2)}` : ""}

Provide a concise technical assessment:
1. Root cause summary.
2. Recommended target Layer 3 artifact (path and action).
3. Exact operational guidance to prevent recurrence.`;
}

/**
 * Builds the Planner prompt: synthesize concrete CandidateProposal JSON based on research findings.
 */
export function buildPlannerPrompt(cluster: SignalCluster, researchFindings: string): string {
  return `You are the PLANNER agent in the mcness self-evolution swarm.
Based on the Researcher findings below, construct a strict CandidateProposal JSON for Layer 3.

### Researcher Findings:
${researchFindings}

### Cluster Metadata:
- Signature: ${cluster.signature}
- Type: ${cluster.type}

### Constraints:
1. Target layer MUST be "L3". Modifying L1 (constitution/enforce) or L2 (bench) is strictly prohibited.
2. If modifying AGENTS.md, keep total lines under 60 and include "Reason: <rationale>".
3. If modifying or creating a skill (skills/<name>/SKILL.md), include valid YAML frontmatter with 'name' and 'description'.
4. Output MUST be a valid JSON object matching the CandidateProposal schema.

Schema:
{
  "id": "cand-${cluster.signature}-${Date.now().toString(36)}",
  "target_layer": "L3",
  "trigger_signature": "${cluster.signature}",
  "title": "Short descriptive title",
  "description": "Clear explanation of the mitigation",
  "changes": [
    {
      "path": "target/path",
      "action": "modify" | "create" | "delete",
      "content": "Full content"
    }
  ],
  "explanation": "Why this fixes the root cause"
}`;
}

/**
 * Builds the Reviewer prompt: audits proposal for constitutional compliance before admission.
 */
export function buildReviewerPrompt(rawProposalJson: string): string {
  return `You are the REVIEWER agent in the mcness self-evolution swarm.
Audit this candidate proposal against constitutional invariants:
1. Is target_layer strictly "L3"?
2. Does it touch any forbidden L1 or L2 paths?
3. If AGENTS.md is changed, does it obey line limits and reason traces?
4. Is it free of conversational fluff, unverified assumptions, or broken syntax?

Candidate JSON:
${rawProposalJson}

If approved, return the candidate JSON (verbatim or with minimal fixes to formatting).
If rejected, explain why starting with "REJECTED: <reason>".`;
}

export class SwarmProposalSynthesizer implements ProposalSynthesizer {
  public readonly name = "swarm-proposal-synthesizer";
  private readonly runner?: SwarmAgentRunner;
  private readonly fallbackSynthesizer: HeadlessPiSynthesizer;
  private readonly config: ModelsConfig;
  private lastTokensUsed = 0;

  constructor(
    runner?: SwarmAgentRunner,
    fallbackSynthesizer?: HeadlessPiSynthesizer,
    config?: ModelsConfig
  ) {
    this.runner = runner;
    this.config = config ?? loadModelsConfig();
    this.fallbackSynthesizer = fallbackSynthesizer ?? new HeadlessPiSynthesizer(this.config);
  }

  getLastTokenUsage(): number {
    return this.lastTokensUsed + (this.fallbackSynthesizer.getLastTokenUsage?.() ?? 0);
  }

  async synthesize(cluster: SignalCluster, context?: Record<string, unknown>): Promise<CandidateProposal | null> {
    this.lastTokensUsed = 0;
    if (!cluster.qualifies_for_patch) {
      return null;
    }

    // If no swarm runner is provided or swarm execution fails, fallback automatically to HeadlessPiSynthesizer
    if (!this.runner) {
      return this.fallbackSynthesizer.synthesize(cluster, context);
    }

    const timeoutMs = Math.min(Math.max(1, (this.config.timeout_seconds ?? 90) * 1000), 180_000);

    try {
      // Step 1: Researcher agent investigates the friction cluster
      const researchPrompt = buildResearcherPrompt(cluster, context);
      const researchFindings = await this.runner("researcher", researchPrompt, timeoutMs);
      this.lastTokensUsed += Math.ceil((researchPrompt.length + researchFindings.length) / 4);

      // Step 2: Planner agent formulates candidate proposal
      const plannerPrompt = buildPlannerPrompt(cluster, researchFindings);
      const plannerOutput = await this.runner("planner", plannerPrompt, timeoutMs);
      this.lastTokensUsed += Math.ceil((plannerPrompt.length + plannerOutput.length) / 4);

      // Step 3: Reviewer agent verifies constitutional compliance
      const reviewerPrompt = buildReviewerPrompt(plannerOutput);
      const reviewerOutput = await this.runner("reviewer", reviewerPrompt, timeoutMs);
      this.lastTokensUsed += Math.ceil((reviewerPrompt.length + reviewerOutput.length) / 4);

      if (reviewerOutput.trim().startsWith("REJECTED")) {
        return this.fallbackSynthesizer.synthesize(cluster, context);
      }

      const proposal = extractProposalJson(reviewerOutput) ?? extractProposalJson(plannerOutput);
      if (proposal) {
        proposal.trigger_signature = cluster.signature;
        return proposal;
      }
    } catch {
      // On any swarm pipeline failure, gracefully fallback to headless single-shot
    }

    return this.fallbackSynthesizer.synthesize(cluster, context);
  }
}
