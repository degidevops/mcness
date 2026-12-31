import { defineTask, type JsonObject, type TaskId, type TaskOutcome, type TaskRuntime } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { evaluateTriggers, type SessionTriggerState } from "../../builder/watch-core.ts";
import { loadCaps } from "../../builder/enforce/admit.ts";
import { ingestLedger } from "../ingest.ts";
import {
  ClusterSnapshotDoc,
  EngineConfigDoc,
  ReflectStateDoc,
  TriggerStateDoc,
  readConfig,
  readReflectStateDoc,
  readTriggerState,
  toJsonValue,
  type ReflectStateDocValue,
} from "../docs.ts";
import type { EnginePaths } from "../storage.ts";
import type { ReflectTaskResult, createReflectTask } from "./reflect.ts";
import type { ClusterTaskResult, createClusterTask } from "./cluster.ts";
import type { CycleTaskResult, createCycleTask } from "./cycle.ts";

export interface TriggerTaskDeps {
  db: SqliteDatabase;
  paths: EnginePaths;
  root: string;
  reflectTask: ReturnType<typeof createReflectTask>;
  clusterTask: ReturnType<typeof createClusterTask>;
  cycleTask?: ReturnType<typeof createCycleTask>;
  onFatal?: (error: string) => void;
  minGapMs?: number;
}

export interface TriggerTaskInput extends JsonObject {}

export type TriggerTaskCheckpoint =
  | { phase: "poll" }
  | { phase: "after_reflect"; childId: TaskId<ReflectTaskResult>; startedAt: string; reasons: string[] }
  | {
      phase: "after_cluster";
      childId: TaskId<ClusterTaskResult>;
      reflectTaskId: TaskId<ReflectTaskResult>;
      startedAt: string;
      reasons: string[];
    }
  | {
      phase: "after_cycle";
      childId: TaskId<CycleTaskResult>;
      clusterTaskId: TaskId<ClusterTaskResult>;
      reflectTaskId: TaskId<ReflectTaskResult>;
      startedAt: string;
      reasons: string[];
    };

type TriggerTaskResult = null;

function outcomeErrorText(outcome: TaskOutcome<unknown> | undefined): string {
  if (!outcome) return "child task outcome missing";
  if (outcome.status === "failed" || outcome.status === "faulted") return outcome.error.message;
  if (outcome.status === "aborted") return outcome.reason ?? "aborted";
  if (outcome.status === "orphaned") return outcome.reason;
  return `unexpected outcome: ${outcome.status}`;
}

function pollMs(config: { pollMinutes: number }): number {
  return Math.max(1, config.pollMinutes) * 60_000;
}

function resetPendingTurns(sessionsValue: unknown): void {
  const sessions = sessionsValue as Record<string, { pendingTurns?: number }> | undefined;
  if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) return;
  for (const cursor of Object.values(sessions)) {
    if (cursor && typeof cursor === "object" && typeof cursor.pendingTurns === "number") {
      cursor.pendingTurns = 0;
    }
  }
}

function sessionsForTrigger(doc: ReflectStateDocValue | undefined): Record<string, SessionTriggerState> {
  const state = readReflectStateDoc(doc);
  const sessions: Record<string, SessionTriggerState> = {};
  for (const [file, cursor] of Object.entries(state.sessions)) {
    sessions[file] = {
      ...(typeof cursor.pendingTurns === "number" ? { pendingTurns: cursor.pendingTurns } : {}),
      ...(typeof cursor.lastActivityTs === "string" ? { lastActivityTs: cursor.lastActivityTs } : {}),
    };
  }
  return sessions;
}

function computeSleepUntil(
  nowMs: number,
  config: { idleMinutes: number; turnThreshold: number; fallbackHours: number; pollMinutes: number },
  sessions: Record<string, SessionTriggerState>,
  lastCycleTs: string | null,
  minGapMs: number,
): number {
  const maxUntil = nowMs + pollMs(config);
  const idleMs = config.idleMinutes * 60_000;
  const fallbackMs = config.fallbackHours * 3_600_000;
  const candidates: number[] = [];
  const lastCycleMs = lastCycleTs ? Date.parse(lastCycleTs) : Number.NaN;
  if (Number.isFinite(lastCycleMs)) {
    candidates.push(lastCycleMs + minGapMs);
    candidates.push(lastCycleMs + fallbackMs);
  }
  for (const session of Object.values(sessions)) {
    const pending = Math.max(0, Math.trunc(session.pendingTurns ?? 0));
    if (pending <= 0) continue;
    const activityMs = Date.parse(session.lastActivityTs ?? "");
    if (Number.isFinite(activityMs)) candidates.push(activityMs + idleMs);
  }
  const future = candidates.filter((value) => Number.isFinite(value) && value > nowMs);
  return future.length > 0 ? Math.min(maxUntil, ...future) : maxUntil;
}

export function createTriggerTask(deps: TriggerTaskDeps) {
  const minGapMs =
    deps.minGapMs ?? loadCaps(deps.root).caps.per_cycle.min_gap_minutes * 60_000;

  async function commitFailure(
    runtime: TaskRuntime<TriggerTaskInput, TriggerTaskCheckpoint, TriggerTaskResult, object>,
    context: Context,
    message: string,
    extra: { reflectTaskId?: TaskId<ReflectTaskResult>; clusterTaskId?: TaskId<ClusterTaskResult>; reasons?: string[] } = {},
  ): Promise<void> {
    const now = runtime.now();
    const iso = new Date(now).toISOString();
    const config = readConfig(await runtime.snapshot(EngineConfigDoc, context));
    const until = computeSleepUntil(now, config, {}, iso, minGapMs);
    await runtime.commit(async (tx) => {
      const td = await tx.doc(TriggerStateDoc);
      td.lastCycleTs = iso;
      td.lastCycleAt = iso;
      td.lastPollAt = iso;
      td.lastError = message;
      td.cycles = (td.cycles ?? 0) + 1;
      if (extra.reflectTaskId !== undefined) td.lastReflectTaskId = extra.reflectTaskId;
      if (extra.clusterTaskId !== undefined) td.lastClusterTaskId = extra.clusterTaskId;
      if (extra.reasons !== undefined) td.lastReasons = extra.reasons;
      const rd = await tx.doc(ReflectStateDoc);
      resetPendingTurns(rd.sessions);
      rd.sessions = toJsonValue(rd.sessions);
      return { status: "sleeping", until, checkpoint: { phase: "poll" } };
    }, context);
  }

  return defineTask<TriggerTaskInput, TriggerTaskCheckpoint, TriggerTaskResult>({
    name: "mcness.trigger",
    version: 1,
    initial: () => ({ phase: "poll" }),
    phases: {
      poll: async (task, runtime, context) => {
        const now = runtime.now();
        const config = readConfig(await runtime.snapshot(EngineConfigDoc, context));
        const trigger = readTriggerState(await runtime.snapshot(TriggerStateDoc, context));
        const reflectDoc = await runtime.snapshot(ReflectStateDoc, context);
        const sessions = sessionsForTrigger(reflectDoc);
        const evaluation = evaluateTriggers(sessions, trigger.lastCycleTs, now, {
          minGapMs,
          idleMs: config.idleMinutes * 60_000,
          turnsThreshold: config.turnThreshold,
          fallbackMs: config.fallbackHours * 3_600_000,
          backlogCount: trigger.deferredCount,
        });
        if (!evaluation.due) {
          const until = computeSleepUntil(now, config, sessions, trigger.lastCycleTs, minGapMs);
          await runtime.commit(async (tx) => {
            const td = await tx.doc(TriggerStateDoc);
            td.lastPollAt = new Date(now).toISOString();
            return { status: "sleeping", until, checkpoint: { phase: "poll" } };
          }, context);
          return;
        }
        const startedAt = new Date(now).toISOString();
        await runtime.commit(async (tx) => {
          const childId = await tx.createTask(deps.reflectTask, {}, { ownership: { kind: "task", taskId: task.id } });
          const td = await tx.doc(TriggerStateDoc);
          td.lastPollAt = startedAt;
          td.lastReasons = evaluation.reasons;
          return {
            status: "waiting",
            checkpoint: { phase: "after_reflect", childId, startedAt, reasons: evaluation.reasons },
            on: [childId],
            policy: "allSettled",
          };
        }, context);
      },
      after_reflect: async (task, runtime, context) => {
        const checkpoint = task.state.checkpoint;
        const outcomes = await runtime.outcomes([checkpoint.childId], context);
        const reflectOutcome = outcomes[0];
        if (!reflectOutcome || reflectOutcome.status !== "completed") {
          await commitFailure(runtime, context, `reflect: ${outcomeErrorText(reflectOutcome)}`, {
            reflectTaskId: checkpoint.childId,
            reasons: checkpoint.reasons,
          });
          return;
        }
        try {
          await ingestLedger(deps.db, deps.paths.ledgerPath, () => runtime.now());
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await commitFailure(runtime, context, `ingest: ${message}`, {
            reflectTaskId: checkpoint.childId,
            reasons: checkpoint.reasons,
          });
          return;
        }
        const config = readConfig(await runtime.snapshot(EngineConfigDoc, context));
        const trigger = readTriggerState(await runtime.snapshot(TriggerStateDoc, context));
        const reflectDoc = await runtime.snapshot(ReflectStateDoc, context);
        const sessions = sessionsForTrigger(reflectDoc);
        const now = runtime.now();
        const evaluation = evaluateTriggers(sessions, trigger.lastCycleTs, now, {
          minGapMs,
          idleMs: config.idleMinutes * 60_000,
          turnsThreshold: config.turnThreshold,
          fallbackMs: config.fallbackHours * 3_600_000,
          backlogCount: trigger.deferredCount,
        });
        if (evaluation.due) {
          const startedAt = new Date(now).toISOString();
          await runtime.commit(async (tx) => {
            const clusterId = await tx.createTask(
              deps.clusterTask,
              {},
              { ownership: { kind: "task", taskId: task.id } },
            );
            const td = await tx.doc(TriggerStateDoc);
            td.lastReflectTaskId = checkpoint.childId;
            td.lastPollAt = startedAt;
            td.lastReasons = evaluation.reasons;
            return {
              status: "waiting",
              checkpoint: {
                phase: "after_cluster",
                childId: clusterId,
                reflectTaskId: checkpoint.childId,
                startedAt,
                reasons: evaluation.reasons,
              },
              on: [clusterId],
              policy: "allSettled",
            };
          }, context);
          return;
        }
        const until = computeSleepUntil(now, config, sessions, trigger.lastCycleTs, minGapMs);
        await runtime.commit(async (tx) => {
          const td = await tx.doc(TriggerStateDoc);
          td.lastPollAt = new Date(now).toISOString();
          td.lastReflectTaskId = checkpoint.childId;
          return { status: "sleeping", until, checkpoint: { phase: "poll" } };
        }, context);
      },
      after_cluster: async (task, runtime, context) => {
        const checkpoint = task.state.checkpoint;
        const outcomes = await runtime.outcomes([checkpoint.childId], context);
        const clusterOutcome = outcomes[0];
        if (!clusterOutcome || clusterOutcome.status !== "completed") {
          await commitFailure(runtime, context, `cluster: ${outcomeErrorText(clusterOutcome)}`, {
            clusterTaskId: checkpoint.childId,
            reflectTaskId: checkpoint.reflectTaskId,
            reasons: checkpoint.reasons,
          });
          return;
        }
        const result = clusterOutcome.result;
        const now = runtime.now();
        const iso = new Date(now).toISOString();
        const config = readConfig(await runtime.snapshot(EngineConfigDoc, context));
        if (deps.cycleTask) {
          const cycleTask = deps.cycleTask;
          await runtime.commit(async (tx) => {
            const snapshot = await tx.doc(ClusterSnapshotDoc);
            snapshot.taskId = checkpoint.childId;
            snapshot.createdAt = result.createdAt;
            snapshot.clustersFound = result.clustersFound;
            snapshot.qualifying = result.qualifying;
            snapshot.clusters = toJsonValue(result.clusters);

            const td = await tx.doc(TriggerStateDoc);
            td.lastPollAt = iso;
            td.lastReflectTaskId = checkpoint.reflectTaskId;
            td.lastClusterTaskId = checkpoint.childId;
            td.lastReasons = checkpoint.reasons;
            td.lastSnapshotAt = iso;

            const cycleId = await tx.createTask(
              cycleTask,
              { clusters: toJsonValue(result.clusters), startedAtMs: now },
              { ownership: { kind: "task", taskId: task.id } },
            );
            return {
              status: "waiting",
              checkpoint: {
                phase: "after_cycle",
                childId: cycleId,
                clusterTaskId: checkpoint.childId,
                reflectTaskId: checkpoint.reflectTaskId,
                startedAt: checkpoint.startedAt,
                reasons: checkpoint.reasons,
              },
              on: [cycleId],
              policy: "allSettled",
            };
          }, context);
          return;
        }
        const until = computeSleepUntil(now, config, {}, iso, minGapMs);
        await runtime.commit(async (tx) => {
          const snapshot = await tx.doc(ClusterSnapshotDoc);
          snapshot.taskId = checkpoint.childId;
          snapshot.createdAt = result.createdAt;
          snapshot.clustersFound = result.clustersFound;
          snapshot.qualifying = result.qualifying;
          snapshot.clusters = toJsonValue(result.clusters);

          const td = await tx.doc(TriggerStateDoc);
          td.lastCycleTs = iso;
          td.lastCycleAt = iso;
          td.lastPollAt = iso;
          td.lastError = null;
          td.cycles = (td.cycles ?? 0) + 1;
          td.lastReflectTaskId = checkpoint.reflectTaskId;
          td.lastClusterTaskId = checkpoint.childId;
          td.lastReasons = checkpoint.reasons;
          td.lastSnapshotAt = iso;

          const rd = await tx.doc(ReflectStateDoc);
          resetPendingTurns(rd.sessions);
          rd.sessions = toJsonValue(rd.sessions);
          return { status: "sleeping", until, checkpoint: { phase: "poll" } };
        }, context);
      },
      after_cycle: async (task, runtime, context) => {
        const checkpoint = task.state.checkpoint;
        const outcomes = await runtime.outcomes([checkpoint.childId], context);
        const cycleOutcome = outcomes[0];
        const cycleResult =
          cycleOutcome?.status === "completed" ? (cycleOutcome.result as CycleTaskResult) : null;
        const error = cycleResult
          ? cycleResult.fatal
            ? cycleResult.last_error ?? "cycle failed"
            : null
          : `cycle: ${outcomeErrorText(cycleOutcome)}`;
        const now = runtime.now();
        const iso = new Date(now).toISOString();
        const config = readConfig(await runtime.snapshot(EngineConfigDoc, context));
        const until = computeSleepUntil(now, config, {}, iso, minGapMs);
        await runtime.commit(async (tx) => {
          const td = await tx.doc(TriggerStateDoc);
          const previousDeferred = td.deferredCount ?? 0;
          const cycleDeferred = cycleResult?.deferred ?? 0;
          td.deferredCount = error ? Math.max(previousDeferred, cycleDeferred) : cycleDeferred;
          td.lastCycleTs = iso;
          td.lastCycleAt = iso;
          td.lastPollAt = iso;
          td.lastError = error;
          td.cycles = (td.cycles ?? 0) + 1;
          td.lastReflectTaskId = checkpoint.reflectTaskId;
          td.lastClusterTaskId = checkpoint.clusterTaskId;
          td.lastCycleTaskId = checkpoint.childId;
          td.lastReasons = checkpoint.reasons;
          td.lastSnapshotAt = iso;

          const rd = await tx.doc(ReflectStateDoc);
          resetPendingTurns(rd.sessions);
          rd.sessions = toJsonValue(rd.sessions);
          return { status: "sleeping", until, checkpoint: { phase: "poll" } };
        }, context);
        if (error) deps.onFatal?.(error);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "trigger aborted" } }),
        context,
      );
    },
  });
}
