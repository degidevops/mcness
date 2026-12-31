import { defineTask, type JsonObject, type TaskId, type TaskOutcome, type Tx } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import type { SignalCluster } from "../../builder/cluster.ts";
import { extractClusterEvidenceTokens } from "../../builder/strategy/quality.ts";
import { loadCaps } from "../../builder/enforce/admit.ts";
import {
  ClusterAttemptsDoc,
  PublishStateDoc,
  TriggerStateDoc,
  readClusterAttemptsDoc,
  readPublishState,
  readTriggerState,
  toJsonValue,
} from "../docs.ts";
import { clusterFromJson } from "../cluster-json.ts";
import {
  hashEvidenceTokens,
  isClusterAttemptBlocked,
  recordClusterAttemptInMap,
  type ClusterAttemptOutcome,
} from "../attempts.ts";
import type { createProposeTask } from "./propose.ts";
import type { createAdmitTask } from "./admit.ts";
import type { createGateTask, GateTaskResult } from "./gate.ts";
import type { createSmokeTask } from "./smoke.ts";
import type { createApplyTask, ApplyTaskResult } from "./apply.ts";
import type { createPublishTask, PublishTaskResult } from "./publish.ts";
import type { createDeployTask } from "./deploy.ts";
import type { createPruneTask } from "./prune.ts";

export type CycleStage = "propose" | "admit" | "gate" | "smoke" | "apply" | "publish" | "deploy" | "prune";

export interface CycleTaskDeps {
  root?: string;
  piAgentRoot?: string;
  proposeTask: ReturnType<typeof createProposeTask>;
  admitTask: ReturnType<typeof createAdmitTask>;
  gateTask: ReturnType<typeof createGateTask>;
  smokeTask: ReturnType<typeof createSmokeTask>;
  applyTask: ReturnType<typeof createApplyTask>;
  publishTask: ReturnType<typeof createPublishTask>;
  deployTask: ReturnType<typeof createDeployTask>;
  pruneTask: ReturnType<typeof createPruneTask>;
}

export interface CycleTaskInput extends JsonObject {
  clusters: JsonValue;
  startedAtMs?: number;
}

interface CycleCheckpointBase {
  queue: JsonValue[];
  index: number;
  stage: CycleStage;
  startedAtMs: number;
  attemptedCount: number;
  appliedCount: number;
  rejectedCount: number;
  deferredCount: number;
  skippedCount: number;
  tokensUsed: number;
  proposal: JsonValue | null;
  gateDecision: JsonValue | null;
  patchId: string | null;
  appliedPatchIds: string[];
  fatal: boolean;
  lastError: string | null;
}

export type CycleTaskCheckpoint =
  | (CycleCheckpointBase & { phase: "step" })
  | (CycleCheckpointBase & { phase: "after"; childId: TaskId<unknown> });

export interface CycleTaskResult {
  applied: number;
  rejected: number;
  deferred: number;
  skipped: number;
  fatal: boolean;
  last_error: string | null;
  applied_patch_ids: string[];
}

function outcomeErrorText(outcome: TaskOutcome<unknown> | undefined): string {
  if (!outcome) return "child task outcome missing";
  if (outcome.status === "failed" || outcome.status === "faulted") return outcome.error.message;
  if (outcome.status === "aborted") return outcome.reason ?? "aborted";
  if (outcome.status === "orphaned") return outcome.reason;
  return `unexpected outcome: ${outcome.status}`;
}

function parseQueue(raw: JsonValue | undefined): JsonValue[] {
  return Array.isArray(raw) ? raw : [];
}

function initialCheckpoint(input: CycleTaskInput): CycleTaskCheckpoint {
  return {
    phase: "step",
    queue: parseQueue(input.clusters),
    index: 0,
    stage: "propose",
    startedAtMs: input.startedAtMs ?? Date.now(),
    attemptedCount: 0,
    appliedCount: 0,
    rejectedCount: 0,
    deferredCount: 0,
    skippedCount: 0,
    tokensUsed: 0,
    proposal: null,
    gateDecision: null,
    patchId: null,
    appliedPatchIds: [],
    fatal: false,
    lastError: null,
  };
}

function skipReason(
  cluster: SignalCluster | null,
  attempts: ReturnType<typeof readClusterAttemptsDoc>,
  nowMs: number,
): string | null {
  if (!cluster) return "invalid_cluster";
  if (!cluster.qualifies_for_patch) return "not_qualifying";
  const tokens = extractClusterEvidenceTokens(cluster);
  if (tokens.length === 0) return "no_evidence";
  if (isClusterAttemptBlocked(attempts[cluster.signature], hashEvidenceTokens(tokens), nowMs)) {
    return "backoff";
  }
  return null;
}

function terminalResult(cp: CycleCheckpointBase): CycleTaskResult {
  return {
    applied: cp.appliedCount,
    rejected: cp.rejectedCount,
    deferred: cp.deferredCount,
    skipped: cp.skippedCount,
    fatal: cp.fatal,
    last_error: cp.lastError,
    applied_patch_ids: cp.appliedPatchIds,
  };
}

function nextCluster(cp: CycleCheckpointBase, extra: Partial<CycleCheckpointBase> = {}): CycleCheckpointBase {
  return {
    ...cp,
    index: cp.index + 1,
    stage: "propose",
    proposal: null,
    gateDecision: null,
    patchId: null,
    ...extra,
  };
}

export function createCycleTask(deps: CycleTaskDeps) {
  const root = deps.root ?? process.cwd();

  async function recordAttempt(
    tx: Tx,
    cluster: SignalCluster,
    outcome: ClusterAttemptOutcome,
    nowMs: number,
  ): Promise<void> {
    const doc = await tx.doc(ClusterAttemptsDoc);
    const attempts = readClusterAttemptsDoc(doc);
    const tokens = extractClusterEvidenceTokens(cluster);
    doc.attempts = toJsonValue(
      recordClusterAttemptInMap(attempts, cluster.signature, outcome, tokens, nowMs),
    );
  }

  return defineTask<CycleTaskInput, CycleTaskCheckpoint, CycleTaskResult>({
    name: "mcness.cycle",
    version: 1,
    initial: initialCheckpoint,
    phases: {
      step: async (task, runtime, context) => {
        let cp: CycleCheckpointBase = { ...task.state.checkpoint };
        const attempts = readClusterAttemptsDoc(await runtime.snapshot(ClusterAttemptsDoc, context));
        const now = runtime.now();

        while (cp.index < cp.queue.length) {
          const cluster = clusterFromJson(cp.queue[cp.index]);
          if (skipReason(cluster, attempts, now) === null) break;
          cp = nextCluster(cp, { skippedCount: cp.skippedCount + 1 });
        }

        if (cp.index >= cp.queue.length) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "completed", result: terminalResult(cp) },
            }),
            context,
          );
          return;
        }

        const clusterJson = cp.queue[cp.index];
        if (cp.stage === "propose") {
          const caps = loadCaps(root).caps.per_cycle;
          const wallMinutes = Math.max(0, (now - cp.startedAtMs) / 60_000);
          const capped =
            cp.attemptedCount >= caps.max_candidate_patches ||
            cp.tokensUsed >= caps.max_tokens ||
            wallMinutes >= caps.max_wall_time_minutes;
          if (capped) {
            const remaining = cp.queue.length - cp.index;
            const deferred = { ...cp, index: cp.queue.length, deferredCount: cp.deferredCount + remaining };
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: { status: "completed", result: terminalResult(deferred) },
              }),
              context,
            );
            return;
          }
        }
        const appliedThisWeek = Object.values(
          readPublishState(await runtime.snapshot(PublishStateDoc, context)),
        ).filter((entry) => entry.deployed === true).length;
        const trigger = readTriggerState(await runtime.snapshot(TriggerStateDoc, context));

        await runtime.commit(
          async (tx) => {
            let childId: TaskId<unknown>;
            const nextCp =
              cp.stage === "propose" ? { ...cp, attemptedCount: cp.attemptedCount + 1 } : cp;
            switch (cp.stage) {
              case "propose":
                childId = (await tx.createTask(
                  deps.proposeTask,
                  { cluster: clusterJson },
                  { ownership: { kind: "task", taskId: task.id } },
                )) as TaskId<unknown>;
                break;
              case "admit":
                childId = (await tx.createTask(
                  deps.admitTask,
                  {
                    proposal: cp.proposal ?? null,
                    cycleState: {
                      patchesAttemptedThisCycle: nextCp.attemptedCount,
                      patchesAppliedThisWeek: appliedThisWeek,
                      tokensUsedThisCycle: cp.tokensUsed,
                      wallTimeMinutes: Math.max(0, (now - cp.startedAtMs) / 60_000),
                      cyclesToday: trigger.cycles,
                      ...(trigger.lastCycleTs ? { lastCycleTs: trigger.lastCycleTs } : {}),
                      nowMs: now,
                    },
                    root,
                  },
                  { ownership: { kind: "task", taskId: task.id } },
                )) as TaskId<unknown>;
                break;
              case "gate":
                childId = (await tx.createTask(
                  deps.gateTask,
                  { proposal: cp.proposal ?? null, root },
                  { ownership: { kind: "task", taskId: task.id } },
                )) as TaskId<unknown>;
                break;
              case "smoke":
                childId = (await tx.createTask(
                  deps.smokeTask,
                  { proposal: cp.proposal ?? null },
                  { ownership: { kind: "task", taskId: task.id } },
                )) as TaskId<unknown>;
                break;
              case "apply":
                childId = (await tx.createTask(
                  deps.applyTask,
                  {
                    proposal: cp.proposal ?? null,
                    gateDecision: cp.gateDecision ?? { passed: false, reasons: [], before_score: 0, after_score: 0 },
                    root,
                  },
                  { ownership: { kind: "task", taskId: task.id } },
                )) as TaskId<unknown>;
                break;
              case "publish":
                childId = (await tx.createTask(
                  deps.publishTask,
                  {
                    proposal: cp.proposal ?? null,
                    gateDecision: cp.gateDecision ?? { passed: false, reasons: [], before_score: 0, after_score: 0 },
                    root,
                  },
                  { ownership: { kind: "task", taskId: task.id } },
                )) as TaskId<unknown>;
                break;
              case "deploy":
                childId = (await tx.createTask(
                  deps.deployTask,
                  {
                    proposal: cp.proposal ?? null,
                    root,
                    ...(deps.piAgentRoot ? { piAgentRoot: deps.piAgentRoot } : {}),
                  },
                  { ownership: { kind: "task", taskId: task.id } },
                )) as TaskId<unknown>;
                break;
              case "prune":
                childId = (await tx.createTask(
                  deps.pruneTask,
                  { root, ...(deps.piAgentRoot ? { piAgentRoot: deps.piAgentRoot } : {}) },
                  { ownership: { kind: "task", taskId: task.id } },
                )) as TaskId<unknown>;
                break;
              default:
                throw new Error(`unknown cycle stage: ${String(cp.stage)}`);
            }
            return {
              status: "waiting",
              checkpoint: { ...nextCp, phase: "after", childId } as CycleTaskCheckpoint,
              on: [childId],
              policy: "allSettled",
            };
          },
          context,
        );
      },
      after: async (task, runtime, context) => {
        const cp: CycleCheckpointBase = { ...task.state.checkpoint };
        const childId = task.state.checkpoint.childId;
        const outcomes = await runtime.outcomes([childId], context);
        const outcome = outcomes[0];
        const cluster = clusterFromJson(cp.queue[cp.index]);
        const now = runtime.now();
        const ok = outcome?.status === "completed";
        const result = ok ? (outcome.result as Record<string, unknown>) : undefined;
        const reason = ok ? undefined : outcomeErrorText(outcome);

        let next: CycleCheckpointBase;
        let attempt: ClusterAttemptOutcome | undefined;

        if (cp.stage === "propose") {
          if (!ok) {
            attempt = "synthesis_error";
            next = nextCluster(cp, { rejectedCount: cp.rejectedCount + 1 });
          } else {
            const proposal = result?.proposal as JsonValue | null | undefined;
            if (!proposal) {
              attempt = "no_proposal";
              next = nextCluster(cp, { rejectedCount: cp.rejectedCount + 1 });
            } else {
              next = {
                ...cp,
                stage: "admit",
                proposal,
                tokensUsed: cp.tokensUsed + (typeof result?.tokensUsed === "number" ? result.tokensUsed : 0),
              };
            }
          }
        } else if (cp.stage === "admit") {
          if (!ok) {
            attempt = "admission_rejected";
            next = nextCluster(cp, { rejectedCount: cp.rejectedCount + 1 });
          } else if (result?.deferred === true) {
            next = nextCluster(cp, { deferredCount: cp.deferredCount + 1 });
          } else if (result?.admitted !== true) {
            attempt = "admission_rejected";
            next = nextCluster(cp, { rejectedCount: cp.rejectedCount + 1 });
          } else {
            next = { ...cp, stage: "gate" };
          }
        } else if (cp.stage === "gate") {
          if (!ok || result?.passed !== true) {
            attempt = "gate_rejected";
            next = nextCluster(cp, { rejectedCount: cp.rejectedCount + 1 });
          } else {
            const gateResult = result as unknown as GateTaskResult;
            next = {
              ...cp,
              stage: "smoke",
              gateDecision: toJsonValue({
                passed: gateResult.passed,
                reasons: gateResult.reasons,
                before_score: gateResult.before_score,
                after_score: gateResult.after_score,
              }),
            };
          }
        } else if (cp.stage === "smoke") {
          if (!ok || result?.passed !== true) {
            attempt = "smoke_rejected";
            next = nextCluster(cp, { rejectedCount: cp.rejectedCount + 1 });
          } else {
            next = { ...cp, stage: "apply" };
          }
        } else if (cp.stage === "apply") {
          if (!ok || result?.applied !== true) {
            attempt = "apply_failed";
            next = nextCluster(cp, { rejectedCount: cp.rejectedCount + 1 });
          } else {
            const applyResult = result as unknown as ApplyTaskResult;
            next = { ...cp, stage: "publish", patchId: applyResult.patch_id };
          }
        } else if (cp.stage === "publish") {
          if (!ok || result?.success !== true) {
            const publishResult = result as unknown as PublishTaskResult | undefined;
            const fatal = publishResult?.fatal === true;
            attempt = "publish_failed";
            next = nextCluster(cp, {
              rejectedCount: cp.rejectedCount + 1,
              fatal: cp.fatal || fatal,
              lastError: fatal
                ? `publish: ${(publishResult?.reasons ?? [reason ?? "publish failed"]).join("; ")}`
                : cp.lastError,
            });
            if (fatal) {
              next = { ...next, index: cp.queue.length };
            }
          } else {
            next = { ...cp, stage: "deploy" };
          }
        } else if (cp.stage === "deploy") {
          if (!ok || result?.deployed !== true) {
            attempt = "deploy_failed";
            next = nextCluster(cp, { rejectedCount: cp.rejectedCount + 1 });
          } else {
            next = { ...cp, stage: "prune" };
          }
        } else {
          const patchId = cp.patchId ?? (typeof result?.patch_id === "string" ? result.patch_id : null);
          next = nextCluster(cp, {
            appliedCount: cp.appliedCount + 1,
            appliedPatchIds: patchId ? [...cp.appliedPatchIds, patchId] : cp.appliedPatchIds,
          });
        }

        await runtime.commit(
          async (tx) => {
            if (attempt && cluster) await recordAttempt(tx, cluster, attempt, now);
            if (next.index >= next.queue.length && next.stage === "propose") {
              return {
                status: "terminal",
                outcome: { status: "completed", result: terminalResult(next) },
              };
            }
            return {
              status: "running",
              checkpoint: { ...next, phase: "step" } as CycleTaskCheckpoint,
            };
          },
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "cycle aborted" } }),
        context,
      );
    },
  });
}
