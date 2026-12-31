import { defineTask, type JsonObject, type TaskRuntime } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { extractProposalJson } from "../../builder/strategy/propose-llm.ts";
import {
  buildPlannerPrompt,
  buildResearcherPrompt,
  buildReviewerPrompt,
} from "../../builder/strategy/propose-swarm.ts";
import { validateProposalQuality } from "../../builder/strategy/quality.ts";
import type { SignalCluster } from "../../builder/cluster.ts";
import { clusterFromJson } from "../cluster-json.ts";
import { ModelRouter, type CallResult, type RouteResult } from "../model-router.ts";
import { loadRoutingConfig, type RoutingConfig } from "../routing.ts";
import { loadProviderKeys } from "../models.ts";
import { proposalToJson, type ProposalJson } from "../proposal-json.ts";

export type ProposalRole = "researcher" | "planner" | "reviewer";

export interface RoleCompletion {
  text: string;
  tokens: number;
}

export type ProposeModelCaller = (
  role: ProposalRole,
  prompt: string,
  runtime: TaskRuntime<ProposeTaskInput, ProposeTaskState, ProposeTaskResult, Record<string, never>>,
) => Promise<CallResult<RoleCompletion>>;

export interface ProposeTaskDeps {
  root?: string;
  routingConfig?: RoutingConfig;
  keysFor?: (provider: string) => string[];
  router?: ModelRouter;
  callModel?: ProposeModelCaller;
}

export interface ProposeTaskInput extends JsonObject {
  cluster: JsonValue;
}

export interface ProposeTaskResult {
  proposal: ProposalJson | null;
  tokensUsed: number;
  reason?: string;
  modelCalls: number;
}

interface ProposeBaseState {
  tokensUsed: number;
  modelCalls: number;
}

export type ProposeTaskState =
  | (ProposeBaseState & { phase: "researcher" })
  | (ProposeBaseState & { phase: "planner"; researchFindings: string })
  | (ProposeBaseState & { phase: "reviewer"; researchFindings: string; plannerOutput: string });

function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((item): item is { type: "text"; text: string } => item.type === "text")
    .map((item) => item.text)
    .join("\n")
    .trim();
}

function isRateLimited(message: string): boolean {
  return /\b429\b|rate.?limit|too many requests|quota/i.test(message);
}

function completionFromMessage(message: AssistantMessage): CallResult<RoleCompletion> {
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    const error = message.errorMessage ?? `model stopped with ${message.stopReason}`;
    return { ok: false, error, rateLimited: isRateLimited(error) };
  }
  const text = assistantText(message);
  if (!text) return { ok: false, error: "model returned empty text" };
  return { ok: true, value: { text, tokens: message.usage.totalTokens } };
}

function defaultCaller(
  router: ModelRouter,
): ProposeModelCaller {
  return async (role, prompt, runtime) => {
    const routed: RouteResult<RoleCompletion> = await router.route<RoleCompletion>(
      async (target, key) => {
        const model = runtime.models.getModel(target.provider, target.model);
        if (!model) {
          return { ok: false, error: `model not found: ${target.provider}/${target.model}` };
        }
        try {
          const message = await runtime.models.completeSimple(
            model,
            {
              systemPrompt: `You are the ${role.toUpperCase()} role in the mcness self-evolution pipeline.`,
              messages: [{ role: "user", content: prompt, timestamp: runtime.now() }],
            },
            {
              signal: runtime.signal,
              ...(key ? { apiKey: key } : {}),
            },
          );
          return completionFromMessage(message);
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          return { ok: false, error: text, rateLimited: isRateLimited(text) };
        }
      },
      { signal: runtime.signal },
    );
    if (routed.ok) return { ok: true, value: routed.value };
    return { ok: false, error: routed.error };
  };
}

export function createProposeTask(deps: ProposeTaskDeps = {}) {
  const root = deps.root ?? process.cwd();
  const routingConfig = deps.routingConfig ?? loadRoutingConfig(root);
  const keysFor = deps.keysFor ?? ((provider: string) => loadProviderKeys()[provider] ?? []);
  const router = deps.router ?? new ModelRouter({ config: routingConfig, keysFor });
  const callModel = deps.callModel ?? defaultCaller(router);

  return defineTask<ProposeTaskInput, ProposeTaskState, ProposeTaskResult, Record<string, never>>({
    name: "mcness.propose",
    version: 1,
    initial: () => ({ phase: "researcher", tokensUsed: 0, modelCalls: 0 }),
    phases: {
      researcher: async (task, runtime, context) => {
        const cluster = clusterFromJson(task.input.cluster);
        if (!cluster || !cluster.qualifies_for_patch) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  proposal: null,
                  tokensUsed: task.state.checkpoint.tokensUsed,
                  reason: cluster ? "cluster_not_qualifying" : "invalid_cluster",
                  modelCalls: task.state.checkpoint.modelCalls,
                },
              },
            }),
            context,
          );
          return;
        }
        const prompt = buildResearcherPrompt(cluster);
        const result = await callModel("researcher", prompt, runtime);
        if (!result.ok) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  proposal: null,
                  tokensUsed: task.state.checkpoint.tokensUsed,
                  reason: `researcher_error: ${result.error}`,
                  modelCalls: task.state.checkpoint.modelCalls + 1,
                },
              },
            }),
            context,
          );
          return;
        }
        await runtime.commit(
          () => ({
            status: "running",
            checkpoint: {
              phase: "planner",
              researchFindings: result.value.text,
              tokensUsed: task.state.checkpoint.tokensUsed + result.value.tokens,
              modelCalls: task.state.checkpoint.modelCalls + 1,
            },
          }),
          context,
        );
      },
      planner: async (task, runtime, context) => {
        const cluster = clusterFromJson(task.input.cluster);
        if (!cluster) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  proposal: null,
                  tokensUsed: task.state.checkpoint.tokensUsed,
                  reason: "invalid_cluster",
                  modelCalls: task.state.checkpoint.modelCalls,
                },
              },
            }),
            context,
          );
          return;
        }
        const prompt = buildPlannerPrompt(cluster, task.state.checkpoint.researchFindings);
        const result = await callModel("planner", prompt, runtime);
        if (!result.ok) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  proposal: null,
                  tokensUsed: task.state.checkpoint.tokensUsed,
                  reason: `planner_error: ${result.error}`,
                  modelCalls: task.state.checkpoint.modelCalls + 1,
                },
              },
            }),
            context,
          );
          return;
        }
        await runtime.commit(
          () => ({
            status: "running",
            checkpoint: {
              phase: "reviewer",
              researchFindings: task.state.checkpoint.researchFindings,
              plannerOutput: result.value.text,
              tokensUsed: task.state.checkpoint.tokensUsed + result.value.tokens,
              modelCalls: task.state.checkpoint.modelCalls + 1,
            },
          }),
          context,
        );
      },
      reviewer: async (task, runtime, context) => {
        const cluster = clusterFromJson(task.input.cluster);
        if (!cluster) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  proposal: null,
                  tokensUsed: task.state.checkpoint.tokensUsed,
                  reason: "invalid_cluster",
                  modelCalls: task.state.checkpoint.modelCalls,
                },
              },
            }),
            context,
          );
          return;
        }
        const prompt = buildReviewerPrompt(task.state.checkpoint.plannerOutput, cluster);
        const result = await callModel("reviewer", prompt, runtime);
        const tokensUsed = task.state.checkpoint.tokensUsed + (result.ok ? result.value.tokens : 0);
        const modelCalls = task.state.checkpoint.modelCalls + 1;
        if (!result.ok) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  proposal: null,
                  tokensUsed,
                  reason: `reviewer_error: ${result.error}`,
                  modelCalls,
                },
              },
            }),
            context,
          );
          return;
        }
        if (result.value.text.trim().startsWith("REJECTED")) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  proposal: null,
                  tokensUsed,
                  reason: "reviewer_rejected",
                  modelCalls,
                },
              },
            }),
            context,
          );
          return;
        }
        const proposal =
          extractProposalJson(result.value.text) ?? extractProposalJson(task.state.checkpoint.plannerOutput);
        if (!proposal) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  proposal: null,
                  tokensUsed,
                  reason: "invalid_proposal_json",
                  modelCalls,
                },
              },
            }),
            context,
          );
          return;
        }
        proposal.trigger_signature = cluster.signature;
        const quality = validateProposalQuality(proposal, cluster);
        if (!quality.valid) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  proposal: null,
                  tokensUsed,
                  reason: `quality_rejected: ${quality.reasons.join("; ")}`,
                  modelCalls,
                },
              },
            }),
            context,
          );
          return;
        }
        const proposalJson = proposalToJson(proposal);
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "completed",
              result: { proposal: proposalJson, tokensUsed, modelCalls },
            },
          }),
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "propose aborted" } }),
        context,
      );
    },
  });
}
