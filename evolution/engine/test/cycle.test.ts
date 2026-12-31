import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonObject, JsonValue } from "@earendil-works/chord/json";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  Harness,
  createRegistry,
  defineExtension,
  defineTask,
  type AnyTask,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { openDurableStorage, openEngineWriter, type EnginePaths } from "../storage.ts";
import { ensureEngineInitialized } from "../init.ts";
import {
  ClusterAttemptsDoc,
  ReflectStateDoc,
  TriggerStateDoc,
  readClusterAttemptsDoc,
  readReflectStateDoc,
  readTriggerState,
  toJsonValue,
} from "../docs.ts";
import { createCycleTask } from "../tasks/cycle.ts";
import { createTriggerTask } from "../tasks/trigger.ts";

function tempPaths(): EnginePaths {
  const home = mkdtempSync(join(tmpdir(), "mcness-engine-cycle-"));
  return {
    home,
    dbPath: join(home, "engine.sqlite"),
    controlDir: join(home, "control"),
    ledgerPath: join(home, "signals.jsonl"),
    pidPath: join(home, "daemon.pid"),
    logPath: join(home, "daemon.log"),
  };
}

function constantTask<TResult extends JsonValue>(name: string, result: TResult) {
  return defineTask<JsonObject, { phase: "run" }, TResult, Record<string, never>>({
    name,
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (_task, runtime, context) => {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result } }),
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "aborted" } }),
        context,
      );
    },
  });
}

async function openHarness(
  paths: EnginePaths,
  buildTasks: (db: Awaited<ReturnType<typeof openEngineWriter>>["db"]) => AnyTask[],
  now: () => number,
) {
  const engine = await openEngineWriter(paths);
  const db = engine.db;
  const tasks = buildTasks(db);
  const storage = await openDurableStorage(db);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "mcness-engine-cycle-test", tasks }));
  const harness = await Harness.open(storage, { models: createModels(), registry, now }, BACKGROUND_CONTEXT);
  const root = await harness.root(BACKGROUND_CONTEXT);
  await ensureEngineInitialized(harness, BACKGROUND_CONTEXT, { root: paths.home, paths, now });
  return {
    harness,
    db,
    root,
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT);
      await engine.close();
    },
  };
}

async function runTask<TInput extends JsonObject>(
  opened: Awaited<ReturnType<typeof openHarness>>,
  task: AnyTask,
  input: TInput,
  timeoutMs = 10_000,
): Promise<TaskRecord<unknown, unknown, unknown>> {
  const id = await opened.harness.commit(
    (tx) =>
      tx.createTask(task, input, {
        ownership: { kind: "conversation" },
        conversationId: opened.root.id as never,
      }),
    BACKGROUND_CONTEXT,
  );
  opened.harness.resume();
  return waitForTask(opened, id as never, (record) => record.state.status === "terminal", timeoutMs);
}

async function waitForTask(
  opened: Awaited<ReturnType<typeof openHarness>>,
  id: never,
  predicate: (record: TaskRecord<unknown, unknown, unknown>) => boolean,
  timeoutMs = 10_000,
): Promise<TaskRecord<unknown, unknown, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const record = await opened.harness.getTask(id, BACKGROUND_CONTEXT);
    if (record && predicate(record as TaskRecord<unknown, unknown, unknown>)) {
      return record as TaskRecord<unknown, unknown, unknown>;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const record = await opened.harness.getTask(id, BACKGROUND_CONTEXT);
  throw new Error(`task did not reach expected state: ${JSON.stringify(record?.state)}`);
}

async function createTask<TInput extends JsonObject>(
  opened: Awaited<ReturnType<typeof openHarness>>,
  task: AnyTask,
  input: TInput,
): Promise<never> {
  return (await opened.harness.commit(
    (tx) =>
      tx.createTask(task, input, {
        ownership: { kind: "conversation" },
        conversationId: opened.root.id as never,
      }),
    BACKGROUND_CONTEXT,
  )) as never;
}

function resultOf(record: TaskRecord<unknown, unknown, unknown>): Record<string, unknown> {
  if (record.state.status !== "terminal" || record.state.outcome.status !== "completed") {
    throw new Error(`task not completed: ${JSON.stringify(record.state)}`);
  }
  return record.state.outcome.result as Record<string, unknown>;
}

function cluster(signature: string) {
  return {
    signature,
    type: "tool_error",
    count: 3,
    first_seen: "2026-12-30T00:00:00.000Z",
    last_seen: "2026-12-30T01:00:00.000Z",
    sample_details: [{ detail: "bash exit code 1 on /tmp/v36.json Durable Enforce" }],
    qualifies_for_patch: true,
  };
}

function candidate(id: string) {
  return {
    id,
    target_layer: "L3",
    trigger_signature: "sig-cycle",
    title: "Add durable skill",
    description: "Adds a durable skill",
    changes: [
      {
        path: "evolution/artifacts/skills/cycle-skill/SKILL.md",
        action: "create",
        content:
          "---\nname: cycle-skill\ndescription: Cycle test skill\n---\n# Cycle\n\nRun the check.\n",
      },
    ],
    explanation: "cycle test",
  };
}

function buildCycle(opts: {
  proposeResult: JsonValue;
  admitResult: JsonValue;
  gateResult: JsonValue;
  smokeResult: JsonValue;
  applyResult: JsonValue;
  publishResult: JsonValue;
  deployResult: JsonValue;
  pruneResult: JsonValue;
}) {
  const proposeTask = constantTask("test.propose", opts.proposeResult);
  const admitTask = constantTask("test.admit", opts.admitResult);
  const gateTask = constantTask("test.gate", opts.gateResult);
  const smokeTask = constantTask("test.smoke", opts.smokeResult);
  const applyTask = constantTask("test.apply", opts.applyResult);
  const publishTask = constantTask("test.publish", opts.publishResult);
  const deployTask = constantTask("test.deploy", opts.deployResult);
  const pruneTask = constantTask("test.prune", opts.pruneResult);
  const cycleTask = createCycleTask({
    root: process.cwd(),
    proposeTask,
    admitTask,
    gateTask,
    smokeTask,
    applyTask,
    publishTask,
    deployTask,
    pruneTask,
  });
  return {
    cycleTask,
    tasks: [proposeTask, admitTask, gateTask, smokeTask, applyTask, publishTask, deployTask, pruneTask, cycleTask],
  };
}

test("cycle task walks the full chain and records applied patch", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const now = () => nowMs;
  const proposal = candidate("cand-cycle-ok");
  const built = buildCycle({
    proposeResult: { proposal, tokensUsed: 12, modelCalls: 1 },
    admitResult: { admitted: true, reasons: [] },
    gateResult: { passed: true, reasons: [], before_score: 1, after_score: 1, worktreeCleaned: true },
    smokeResult: { passed: true, reasons: [] },
    applyResult: { applied: true, patch_id: "cand-cycle-ok", branch: "evolve/cand-cycle-ok", commit: "abc", reasons: [] },
    publishResult: { success: true, fatal: false, patch_id: "cand-cycle-ok", reasons: [] },
    deployResult: { deployed: true, patch_id: "cand-cycle-ok", deployed_artifacts: 1, reasons: [] },
    pruneResult: { pruned_count: 0, decommissioned: [], reasons: [] },
  });
  const opened = await openHarness(paths, () => built.tasks, now);
  try {
    const record = await runTask(opened, built.cycleTask, {
      clusters: [cluster("sig-cycle-ok")],
      startedAtMs: nowMs,
    });
    const result = resultOf(record);
    assert.equal(result.applied, 1, JSON.stringify(result));
    assert.equal(result.rejected, 0);
    assert.deepEqual(result.applied_patch_ids, ["cand-cycle-ok"]);
    assert.equal(result.fatal, false);
    const attempts = readClusterAttemptsDoc(await opened.harness.snapshot(ClusterAttemptsDoc, BACKGROUND_CONTEXT));
    assert.deepEqual(attempts, {});
  } finally {
    await opened.close();
  }
});

test("cycle task records fatal publish failure and skips the cluster on backoff", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const now = () => nowMs;
  const proposal = candidate("cand-cycle-fatal");
  const built = buildCycle({
    proposeResult: { proposal, tokensUsed: 12, modelCalls: 1 },
    admitResult: { admitted: true, reasons: [] },
    gateResult: { passed: true, reasons: [], before_score: 1, after_score: 1, worktreeCleaned: true },
    smokeResult: { passed: true, reasons: [] },
    applyResult: { applied: true, patch_id: "cand-cycle-fatal", branch: "evolve/cand-cycle-fatal", commit: "abc", reasons: [] },
    publishResult: { success: false, fatal: true, patch_id: "cand-cycle-fatal", reasons: ["merge boom"] },
    deployResult: { deployed: true, patch_id: "cand-cycle-fatal", deployed_artifacts: 1, reasons: [] },
    pruneResult: { pruned_count: 0, decommissioned: [], reasons: [] },
  });
  const opened = await openHarness(paths, () => built.tasks, now);
  try {
    const first = resultOf(
      await runTask(opened, built.cycleTask, { clusters: [cluster("sig-cycle-fatal")], startedAtMs: nowMs }),
    );
    assert.equal(first.fatal, true, JSON.stringify(first));
    assert.equal(first.applied, 0);
    assert.equal(first.rejected, 1);
    assert.match(String(first.last_error), /merge boom/);
    const attempts = readClusterAttemptsDoc(await opened.harness.snapshot(ClusterAttemptsDoc, BACKGROUND_CONTEXT));
    assert.equal(attempts["sig-cycle-fatal"]?.outcome, "publish_failed");

    const second = resultOf(
      await runTask(opened, built.cycleTask, { clusters: [cluster("sig-cycle-fatal")], startedAtMs: nowMs }),
    );
    assert.equal(second.applied, 0);
    assert.equal(second.skipped, 1);
    assert.equal(second.rejected, 0);
  } finally {
    await opened.close();
  }
});

test("cycle task counts deferred admissions", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const now = () => nowMs;
  const proposal = candidate("cand-cycle-deferred");
  const built = buildCycle({
    proposeResult: { proposal, tokensUsed: 12, modelCalls: 1 },
    admitResult: { admitted: false, deferred: true, reasons: ["Batch capacity reached"] },
    gateResult: { passed: true, reasons: [], before_score: 1, after_score: 1, worktreeCleaned: true },
    smokeResult: { passed: true, reasons: [] },
    applyResult: { applied: true, patch_id: "cand-cycle-deferred", branch: "b", commit: "abc", reasons: [] },
    publishResult: { success: true, fatal: false, patch_id: "cand-cycle-deferred", reasons: [] },
    deployResult: { deployed: true, patch_id: "cand-cycle-deferred", deployed_artifacts: 1, reasons: [] },
    pruneResult: { pruned_count: 0, decommissioned: [], reasons: [] },
  });
  const opened = await openHarness(paths, () => built.tasks, now);
  try {
    const result = resultOf(
      await runTask(opened, built.cycleTask, { clusters: [cluster("sig-cycle-deferred")], startedAtMs: nowMs }),
    );
    assert.equal(result.deferred, 1, JSON.stringify(result));
    assert.equal(result.applied, 0);
  } finally {
    await opened.close();
  }
});

test("trigger task finalizes after durable cycle and reports fatal errors", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const now = () => nowMs;
  writeFileSync(paths.ledgerPath, "");
  const reflectTask = constantTask("test.reflect", null);
  const clusterTask = constantTask("test.cluster", {
    clusters: [],
    clustersFound: 0,
    qualifying: 0,
    minOccurrences: 1,
    createdAt: new Date(nowMs).toISOString(),
  });
  let fatalMessage: string | null = null;
  let cycleResult: JsonValue = {
    applied: 1,
    rejected: 0,
    deferred: 2,
    skipped: 0,
    fatal: false,
    last_error: null,
    applied_patch_ids: ["cand-trigger"],
  };
  const cycleTask = defineTask<JsonObject, { phase: "run" }, JsonValue, Record<string, never>>({
    name: "test.cycle",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (_task, runtime, context) => {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: cycleResult } }),
          context,
        );
      },
    },
  });
  let triggerTask: AnyTask | undefined;
  const opened = await openHarness(
    paths,
    (db) => {
      triggerTask = createTriggerTask({
        db,
        paths,
        root: process.cwd(),
        reflectTask,
        clusterTask,
        cycleTask,
        onFatal: (message) => {
          fatalMessage = message;
        },
        minGapMs: 1,
      });
      return [reflectTask, clusterTask, cycleTask, triggerTask];
    },
    now,
  );
  try {
    if (!triggerTask) throw new Error("trigger task not created");
    await opened.harness.commit(async (tx) => {
      const td = await tx.doc(TriggerStateDoc);
      td.lastCycleTs = "2026-01-01T00:00:00.000Z";
      td.lastCycleAt = "2026-01-01T00:00:00.000Z";
      td.deferredCount = 1;
      const rd = await tx.doc(ReflectStateDoc);
      rd.sessions = toJsonValue({ "s1.jsonl": { pendingTurns: 4, lastActivityTs: "2026-12-31T23:00:00.000Z" } });
    }, BACKGROUND_CONTEXT);

    const firstId = await createTask(opened, triggerTask, {});
    opened.harness.resume();
    await waitForTask(
      opened,
      firstId,
      (record) => {
        const state = record.state;
        return state.status === "sleeping" && state.checkpoint !== undefined;
      },
    );
    const state = readTriggerState(await opened.harness.snapshot(TriggerStateDoc, BACKGROUND_CONTEXT));
    assert.equal(state.cycles, 1);
    assert.equal(state.deferredCount, 2);
    assert.equal(state.lastError, null);
    assert.equal(state.lastCycleTs, new Date(nowMs).toISOString());
    assert.equal(fatalMessage, null);
    const reflect = readReflectStateDoc(await opened.harness.snapshot(ReflectStateDoc, BACKGROUND_CONTEXT));
    assert.equal(reflect.sessions["s1.jsonl"]?.pendingTurns, 0);

    cycleResult = {
      applied: 0,
      rejected: 1,
      deferred: 1,
      skipped: 0,
      fatal: true,
      last_error: "publish: merge boom",
      applied_patch_ids: [],
    };
    fatalMessage = null;
    await opened.harness.commit(async (tx) => {
      const td = await tx.doc(TriggerStateDoc);
      td.lastCycleTs = "2026-01-01T00:00:00.000Z";
      td.lastCycleAt = "2026-01-01T00:00:00.000Z";
      td.deferredCount = 5;
    }, BACKGROUND_CONTEXT);
    const secondId = await createTask(opened, triggerTask, {});
    opened.harness.resume();
    await waitForTask(
      opened,
      secondId,
      (record) => {
        const state = record.state;
        return state.status === "sleeping" && state.checkpoint !== undefined;
      },
    );
    const fatalState = readTriggerState(await opened.harness.snapshot(TriggerStateDoc, BACKGROUND_CONTEXT));
    assert.equal(fatalState.lastError, "publish: merge boom");
    assert.equal(fatalState.deferredCount, 5);
    assert.equal(fatalMessage, "publish: merge boom");
  } finally {
    await opened.close();
  }
});
