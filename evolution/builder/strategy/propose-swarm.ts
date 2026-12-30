import type { SignalCluster } from "../cluster.ts";
import type { CandidateProposal } from "./propose.ts";
import type { ProposalSynthesizer } from "./synthesizer-interface.ts";
import {
  HeadlessPiSynthesizer,
  extractProposalJson,
  buildHeadlessPiArgs,
  runHeadlessPi,
  type ModelsConfig,
  loadModelsConfig,
} from "./propose-llm.ts";
import { extractClusterEvidenceTokens, validateProposalQuality } from "./quality.ts";

const MAX_SWARM_TIMEOUT_MS = 180_000;

/** Production Pi-backed runner for one swarm role turn. */
export function createDefaultSwarmAgentRunner(config: ModelsConfig = loadModelsConfig()): SwarmAgentRunner {
  const model = config.primary;
  return async (_agent, prompt, timeoutMs, signal) => {
    const bin = process.env.MCNESS_PI_BIN || process.env.PI_SWARM_PI_BIN || "pi";
    const timeout = Math.max(1, Math.min(timeoutMs || MAX_SWARM_TIMEOUT_MS, MAX_SWARM_TIMEOUT_MS));
    return runHeadlessPi(
      bin,
      buildHeadlessPiArgs(model, prompt, config.extensions),
      timeout,
      signal,
    );
  };
}

/** Production 3-role swarm synthesizer with automatic Headless fallback. */
export function createDefaultSwarmSynthesizer(
  config: ModelsConfig = loadModelsConfig(),
): SwarmProposalSynthesizer {
  return new SwarmProposalSynthesizer(createDefaultSwarmAgentRunner(config), undefined, config);
}

export interface SwarmAgentRunner {
  (
    agent: "researcher" | "planner" | "reviewer",
    prompt: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string>;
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
- Samples: ${JSON.stringify(cluster.sample_details.slice(0, 3), null, 2)}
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
  const evidenceTokens = extractClusterEvidenceTokens(cluster);
  return `You are the PLANNER agent in the mcness self-evolution swarm.
Based on the Researcher findings below, construct a strict CandidateProposal JSON for Layer 3.

### Researcher Findings:
${researchFindings}

### Cluster Metadata:
- Signature: ${cluster.signature}
- Type: ${cluster.type}
- Count: ${cluster.count}
- Sample Details:
${JSON.stringify(cluster.sample_details.slice(0, 5), null, 2)}
- Extractable Evidence Tokens: ${evidenceTokens.length > 0 ? evidenceTokens.slice(0, 10).join(", ") : "(none)"}

### Constraints:
1. Target layer MUST be "L3". Modifying L1 (constitution/enforce) or L2 (bench) is strictly prohibited.
2. If modifying AGENTS.md, keep total lines under 60 and include "Reason: <rationale>".
3. If modifying or creating a skill (skills/<name>/SKILL.md), include valid YAML frontmatter with 'name' and 'description'.
4. Ground the proposal in at least one concrete evidence token/sample detail above (file path, command, module name, error code, or output fragment). Generic advice will be rejected.
5. Do NOT use generic boilerplate such as "investigate the exact failed operation", "reproduce it, identify the root cause", "apply the smallest Layer 3 correction", or "rerun the full benchmark gate".
6. Skill bodies must be at least 160 characters and 25 words with backticked concrete commands/paths/error tokens and explicit verification steps.
7. Title must be at least 5 chars, description and explanation at least 15 chars each, and changes must be non-empty.
8. Output MUST be a valid JSON object matching the CandidateProposal schema.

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
export function buildReviewerPrompt(rawProposalJson: string, cluster?: SignalCluster): string {
  const samples = cluster ? JSON.stringify(cluster.sample_details.slice(0, 5), null, 2) : "(not provided)";
  return `You are the REVIEWER agent in the mcness self-evolution swarm.
Audit this candidate proposal against constitutional invariants and quality requirements:
1. Is target_layer strictly "L3"?
2. Does it touch any forbidden L1 or L2 paths?
3. If AGENTS.md is changed, does it obey line limits and reason traces?
4. Is it free of conversational fluff, unverified assumptions, or broken syntax?
5. Is the proposal grounded in at least one concrete evidence item from the cluster samples below (file path, command, module name, error code, or output fragment)?
6. Does it avoid generic boilerplate (e.g. "investigate the exact failed operation", "reproduce it, identify the root cause", "apply the smallest Layer 3 correction", "rerun the full benchmark gate")?
7. If a skill is created/modified, is its body at least 160 characters and 25 words with concrete backticked detail and verification steps?

Cluster Signature: ${cluster?.signature ?? "(unknown)"}
Cluster Samples:
${samples}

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
    const rawSignal = context?.signal;
    const signal = rawSignal instanceof AbortSignal ? rawSignal : undefined;

    try {
      // Step 1: Researcher agent investigates the friction cluster
      const researchPrompt = buildResearcherPrompt(cluster, context);
      const researchFindings = await this.runner("researcher", researchPrompt, timeoutMs, signal);
      this.lastTokensUsed += Math.ceil((researchPrompt.length + researchFindings.length) / 4);
      if (signal?.aborted) return null;

      // Step 2: Planner agent formulates candidate proposal
      const plannerPrompt = buildPlannerPrompt(cluster, researchFindings);
      const plannerOutput = await this.runner("planner", plannerPrompt, timeoutMs, signal);
      this.lastTokensUsed += Math.ceil((plannerPrompt.length + plannerOutput.length) / 4);
      if (signal?.aborted) return null;

      // Step 3: Reviewer agent verifies constitutional compliance
      const reviewerPrompt = buildReviewerPrompt(plannerOutput, cluster);
      const reviewerOutput = await this.runner("reviewer", reviewerPrompt, timeoutMs, signal);
      this.lastTokensUsed += Math.ceil((reviewerPrompt.length + reviewerOutput.length) / 4);

      if (reviewerOutput.trim().startsWith("REJECTED")) {
        return this.fallbackSynthesizer.synthesize(cluster, context);
      }

      const proposal = extractProposalJson(reviewerOutput) ?? extractProposalJson(plannerOutput);
      if (proposal) {
        proposal.trigger_signature = cluster.signature;
        if (validateProposalQuality(proposal, cluster).valid) {
          return proposal;
        }
      }
    } catch {
      if (signal?.aborted) return null;
      // On any swarm pipeline failure, gracefully fallback to headless single-shot
    }

    return this.fallbackSynthesizer.synthesize(cluster, context);
  }
}
