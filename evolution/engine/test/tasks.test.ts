import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  Harness,
  createRegistry,
  defineExtension,
  type AnyTask,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { openDurableStorage, openEngineWriter, type EnginePaths } from "../storage.ts";
import { ensureEngineInitialized } from "../init.ts";
import {
  ClusterAttemptsDoc,
  ClusterSnapshotDoc,
  EngineConfigDoc,
  MigrationDoc,
  ReflectStateDoc,
  TriggerStateDoc,
  readClusterAttemptsDoc,
  readClusterSnapshot,
  readReflectStateDoc,
  readTriggerState,
} from "../docs.ts";
import { createTriggerTask } from "../tasks/trigger.ts";
import { createReflectTask } from "../tasks/reflect.ts";
import { createClusterTask } from "../tasks/cluster.ts";
import { processSpool, type SpoolRequest } from "../spool.ts";
import { applyControlRequest } from "../tasks/service-control.ts";
import { recordClusterAttemptInMap } from "../attempts.ts";

function tempPaths(): EnginePaths {
  const home = mkdtempSync(join(tmpdir(), "mcness-engine-tasks-"));
  return {
    home,
    dbPath: join(home, "engine.sqlite"),
    controlDir: join(home, "control"),
    ledgerPath: join(home, "signals.jsonl"),
    pidPath: join(home, "daemon.pid"),
    logPath: join(home, "daemon.log"),
  };
}

type TaskBuilder = (db: Awaited<ReturnType<typeof openNodeSqliteDatabase>>) => AnyTask[];

async function openHarness(paths: EnginePaths, buildTasks: TaskBuilder, now: () => number) {
  const engine = await openEngineWriter(paths);
  const db = engine.db;
  const tasks = buildTasks(db);
  const byKind = new Map(tasks.map((task) => [(task as unknown as { definition: { name: string } }).definition.name, task]));
  const storage = await openDurableStorage(db);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "mcness-engine-test", tasks }));
  const harness = await Harness.open(
    storage,
    { models: createModels(), registry, now },
    BACKGROUND_CONTEXT,
  );
  const root = await harness.root(BACKGROUND_CONTEXT);
  return {
    harness,
    root,
    db,
    tasks: byKind,
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT);
      await engine.close();
    },
  };
}

async function createRootTask(
  harness: Harness,
  conversationId: number,
  task: AnyTask | undefined,
): Promise<number> {
  if (!task) throw new Error("task not registered");
  const id = await harness.commit(
    (tx) =>
      tx.createTask(task, {}, {
        ownership: { kind: "conversation" },
        conversationId: conversationId as never,
      }),
    BACKGROUND_CONTEXT,
  );
  return id as unknown as number;
}

async function waitFor(
  harness: Harness,
  id: number,
  predicate: (record: TaskRecord<unknown, unknown, unknown>) => boolean,
  timeoutMs = 5000,
): Promise<TaskRecord<unknown, unknown, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const record = await harness.getTask(id as never, BACKGROUND_CONTEXT);
    if (record && predicate(record as TaskRecord<unknown, unknown, unknown>)) {
      return record as TaskRecord<unknown, unknown, unknown>;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const record = await harness.getTask(id as never, BACKGROUND_CONTEXT);
  throw new Error(`task ${id} did not reach expected state: ${JSON.stringify(record?.state)}`);
}

function sessionLines(entries: Array<{ role: string; text: string; ts?: string }>): string {
  return (
    entries
      .map((entry, index) =>
        JSON.stringify({
          type: "message",
          id: `m${index + 1}`,
          timestamp: entry.ts ?? "2026-12-31T00:00:00.000Z",
          message: { role: entry.role, content: [{ type: "text", text: entry.text }] },
        }),
      )
      .join("\n") + "\n"
  );
}

function signalLine(signature: string, detail: Record<string, unknown>, entryRef: string): string {
  return (
    JSON.stringify({
      ts: "2026-12-31T00:00:00.000Z",
      type: "tool_error",
      session_id: "s1",
      entry_ref: entryRef,
      task_ref: null,
      signature,
      detail,
    }) + "\n"
  );
}

test("trigger task sleeps while not due and records no cycle", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2026-12-31T02:00:00.000Z");
  const now = () => nowMs;
  const sessionsDir = join(paths.home, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionFile = join(sessionsDir, "s1.jsonl");
  writeFileSync(sessionFile, sessionLines([{ role: "assistant", text: "Done." }]));
  writeFileSync(paths.ledgerPath, "");

  const opened = await openHarness(paths, (db) => {
    const reflectTask = createReflectTask({ ledgerPath: paths.ledgerPath, sessionsDir });
    const clusterTask = createClusterTask({ ledgerPath: paths.ledgerPath });
    const triggerTask = createTriggerTask({ db, paths, root: paths.home, reflectTask, clusterTask });
    return [triggerTask, reflectTask, clusterTask];
  }, now);
  try {
    await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, { root: paths.home, paths, now });
    await opened.harness.commit(async (tx) => {
      const config = await tx.doc(EngineConfigDoc);
      config.turnThreshold = 5;
      const reflect = await tx.doc(ReflectStateDoc);
      reflect.sessions = {
        [sessionFile]: {
          offset: 0,
          pendingTurns: 1,
          lastActivityTs: new Date(nowMs - 60_000).toISOString(),
        },
      };
      const trigger = await tx.doc(TriggerStateDoc);
      trigger.lastCycleTs = new Date(nowMs - 60_000).toISOString();
    }, BACKGROUND_CONTEXT);

    const id = await createRootTask(opened.harness, opened.root.id as never, opened.tasks.get("mcness.trigger"));
    opened.harness.resume();
    const record = await waitFor(opened.harness, id, (r) => r.state.status === "sleeping");
    assert.equal(record.state.status, "sleeping");
    const trigger = readTriggerState(await opened.harness.snapshot(TriggerStateDoc, BACKGROUND_CONTEXT));
    assert.equal(trigger.cycles, 0);
    assert.equal(trigger.lastCycleTs, new Date(nowMs - 60_000).toISOString());
    assert.equal(trigger.lastReflectTaskId, null);
  } finally {
    await opened.close();
  }
});

test("trigger task runs reflect then cluster when due and commits snapshots", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2026-12-31T02:00:00.000Z");
  const now = () => nowMs;
  const sessionsDir = join(paths.home, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionFile = join(sessionsDir, "s1.jsonl");
  writeFileSync(sessionFile, sessionLines([{ role: "assistant", text: "Done." }]));
  writeFileSync(paths.ledgerPath, "");

  const opened = await openHarness(paths, (db) => {
    const reflectTask = createReflectTask({ ledgerPath: paths.ledgerPath, sessionsDir });
    const clusterTask = createClusterTask({ ledgerPath: paths.ledgerPath });
    const triggerTask = createTriggerTask({ db, paths, root: paths.home, reflectTask, clusterTask });
    return [triggerTask, reflectTask, clusterTask];
  }, now);
  try {
    await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, { root: paths.home, paths, now });
    await opened.harness.commit(async (tx) => {
      const config = await tx.doc(EngineConfigDoc);
      config.turnThreshold = 1;
      const reflect = await tx.doc(ReflectStateDoc);
      reflect.sessions = {
        [sessionFile]: {
          offset: 0,
          pendingTurns: 1,
          lastActivityTs: "2026-12-31T00:00:00.000Z",
        },
      };
    }, BACKGROUND_CONTEXT);

    const id = await createRootTask(opened.harness, opened.root.id as never, opened.tasks.get("mcness.trigger"));
    opened.harness.resume();
    const record = await waitFor(opened.harness, id, (r) => r.state.status === "sleeping");
    assert.equal(record.state.status, "sleeping");
    const trigger = readTriggerState(await opened.harness.snapshot(TriggerStateDoc, BACKGROUND_CONTEXT));
    assert.equal(trigger.cycles, 1);
    assert.equal(trigger.lastCycleTs, new Date(nowMs).toISOString());
    assert.equal(trigger.lastCycleAt, new Date(nowMs).toISOString());
    assert.equal(trigger.lastError, null);
    assert.ok(trigger.lastReflectTaskId !== null);
    assert.ok(trigger.lastClusterTaskId !== null);
    assert.ok(trigger.lastReasons.length > 0);
    assert.equal(trigger.lastSnapshotAt, new Date(nowMs).toISOString());

    const snapshot = readClusterSnapshot(await opened.harness.snapshot(ClusterSnapshotDoc, BACKGROUND_CONTEXT));
    assert.equal(snapshot.taskId, trigger.lastClusterTaskId);
    assert.equal(snapshot.clustersFound, 0);
    assert.equal(snapshot.qualifying, 0);
    assert.deepEqual(snapshot.clusters, []);

    const reflect = readReflectStateDoc(await opened.harness.snapshot(ReflectStateDoc, BACKGROUND_CONTEXT));
    assert.equal(reflect.sessions[sessionFile]?.pendingTurns, 0);
    assert.equal(reflect.lastRunTs, new Date(nowMs).toISOString());
  } finally {
    await opened.close();
  }
});

test("trigger task advances cycle and resets pending turns when reflect fails", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2026-12-31T02:00:00.000Z");
  const now = () => nowMs;
  const sessionsDir = join(paths.home, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionFile = join(sessionsDir, "s1.jsonl");
  writeFileSync(
    sessionFile,
    sessionLines([
      { role: "assistant", text: "Implemented." },
      { role: "user", text: "Why did you use mock?" },
    ]),
  );
  mkdirSync(paths.ledgerPath, { recursive: true });

  const opened = await openHarness(paths, (db) => {
    const reflectTask = createReflectTask({ ledgerPath: paths.ledgerPath, sessionsDir });
    const clusterTask = createClusterTask({ ledgerPath: paths.ledgerPath });
    const triggerTask = createTriggerTask({ db, paths, root: paths.home, reflectTask, clusterTask });
    return [triggerTask, reflectTask, clusterTask];
  }, now);
  try {
    await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, { root: paths.home, paths, now });
    await opened.harness.commit(async (tx) => {
      const config = await tx.doc(EngineConfigDoc);
      config.turnThreshold = 1;
      const reflect = await tx.doc(ReflectStateDoc);
      reflect.sessions = {
        [sessionFile]: {
          offset: 0,
          pendingTurns: 5,
          lastActivityTs: "2026-12-31T00:00:00.000Z",
        },
      };
      const trigger = await tx.doc(TriggerStateDoc);
      trigger.deferredCount = 3;
    }, BACKGROUND_CONTEXT);

    const id = await createRootTask(opened.harness, opened.root.id as never, opened.tasks.get("mcness.trigger"));
    opened.harness.resume();
    await waitFor(opened.harness, id, (r) => r.state.status === "sleeping");
    const trigger = readTriggerState(await opened.harness.snapshot(TriggerStateDoc, BACKGROUND_CONTEXT));
    assert.equal(trigger.cycles, 1);
    assert.equal(trigger.lastCycleTs, new Date(nowMs).toISOString());
    assert.match(trigger.lastError ?? "", /^reflect:/);
    assert.equal(trigger.deferredCount, 3);
    assert.equal(trigger.lastClusterTaskId, null);
    const reflect = readReflectStateDoc(await opened.harness.snapshot(ReflectStateDoc, BACKGROUND_CONTEXT));
    assert.equal(reflect.sessions[sessionFile]?.pendingTurns, 0);
  } finally {
    await opened.close();
  }
});

test("reflect task appends signals once and persists cursor", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2026-12-31T02:00:00.000Z");
  const now = () => nowMs;
  const sessionsDir = join(paths.home, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionFile = join(sessionsDir, "s1.jsonl");
  writeFileSync(
    sessionFile,
    sessionLines([
      { role: "assistant", text: "Implemented." },
      { role: "user", text: "Why did you use mock?" },
    ]),
  );
  const opened = await openHarness(paths, () => [createReflectTask({ ledgerPath: paths.ledgerPath, sessionsDir })], now);
  try {
    await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, { root: paths.home, paths, now });
    const firstId = await createRootTask(opened.harness, opened.root.id as never, opened.tasks.get("mcness.reflect"));
    opened.harness.resume();
    const first = await waitFor(opened.harness, firstId, (r) => r.state.status === "terminal");
    if (first.state.status !== "terminal" || first.state.outcome.status !== "completed") {
      throw new Error("expected completed");
    }
    assert.deepEqual(first.state.outcome.result, { scannedFiles: 1, signalsEmitted: 1, assistantTurns: 1 });

    const lines = readFileSync(paths.ledgerPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const signal = JSON.parse(lines[0]) as { signature: string; type: string };
    assert.equal(signal.type, "user_correction");
    assert.ok(signal.signature.length > 0);

    const reflect = readReflectStateDoc(await opened.harness.snapshot(ReflectStateDoc, BACKGROUND_CONTEXT));
    assert.equal(reflect.sessions[sessionFile]?.pendingTurns, 1);
    assert.equal(reflect.lastRunTs, new Date(nowMs).toISOString());

    const secondId = await createRootTask(opened.harness, opened.root.id as never, opened.tasks.get("mcness.reflect"));
    const second = await waitFor(opened.harness, secondId, (r) => r.state.status === "terminal");
    if (second.state.status !== "terminal" || second.state.outcome.status !== "completed") {
      throw new Error("expected completed");
    }
    assert.deepEqual(second.state.outcome.result, { scannedFiles: 1, signalsEmitted: 0, assistantTurns: 0 });
    assert.equal(readFileSync(paths.ledgerPath, "utf8").trim().split("\n").length, 1);
  } finally {
    await opened.close();
  }
});

test("cluster task clusters ledger entries and reports counts", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2026-12-31T02:00:00.000Z");
  const now = () => nowMs;
  writeFileSync(
    paths.ledgerPath,
    signalLine("sig-a", { message: "failed" }, "e1") + signalLine("sig-a", { message: "failed" }, "e2"),
  );
  const opened = await openHarness(paths, () => [createClusterTask({ ledgerPath: paths.ledgerPath })], now);
  try {
    await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, { root: paths.home, paths, now });
    const id = await createRootTask(opened.harness, opened.root.id as never, opened.tasks.get("mcness.cluster"));
    opened.harness.resume();
    const record = await waitFor(opened.harness, id, (r) => r.state.status === "terminal");
    if (record.state.status !== "terminal" || record.state.outcome.status !== "completed") {
      throw new Error("expected completed");
    }
    const result = record.state.outcome.result as {
      clusters: Array<{ signature: string }>;
      clustersFound: number;
      qualifying: number;
      minOccurrences: number;
    };
    assert.equal(result.clustersFound, 1);
    assert.equal(result.qualifying, 1);
    assert.equal(result.minOccurrences, 2);
    assert.equal(result.clusters[0]?.signature, "sig-a");
  } finally {
    await opened.close();
  }
});

test("ensureEngineInitialized imports legacy state once and never overwrites", async () => {
  const paths = tempPaths();
  const root = mkdtempSync(join(tmpdir(), "mcness-engine-legacy-root-"));
  mkdirSync(join(root, "evolution", "builder"), { recursive: true });
  mkdirSync(join(root, "evolution", "reports"), { recursive: true });
  writeFileSync(
    join(root, "evolution", "builder", "watch-state.json"),
    JSON.stringify({ lastCycleTs: "2026-12-30T00:00:00.000Z", deferredCount: 4 }),
  );
  writeFileSync(
    join(root, "evolution", "reports", "cluster-attempts.json"),
    JSON.stringify({ "sig-a": { outcome: "rejected", attempts: 2, evidence_hash: "abc" } }),
  );
  writeFileSync(
    join(paths.home, "reflect-state.json"),
    JSON.stringify({
      sessions: { "/tmp/s1.jsonl": { offset: 10, pendingTurns: 2 } },
      lastRunTs: "2026-12-30T01:00:00.000Z",
    }),
  );
  const nowMs = Date.parse("2026-12-31T02:00:00.000Z");
  const now = () => nowMs;
  const opened = await openHarness(paths, () => [], now);
  try {
    await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, { root, paths, now });
    const trigger = readTriggerState(await opened.harness.snapshot(TriggerStateDoc, BACKGROUND_CONTEXT));
    assert.equal(trigger.lastCycleTs, "2026-12-30T00:00:00.000Z");
    assert.equal(trigger.lastCycleAt, "2026-12-30T00:00:00.000Z");
    assert.equal(trigger.deferredCount, 4);
    const reflect = readReflectStateDoc(await opened.harness.snapshot(ReflectStateDoc, BACKGROUND_CONTEXT));
    assert.deepEqual(reflect.sessions, { "/tmp/s1.jsonl": { offset: 10, pendingTurns: 2 } });
    assert.equal(reflect.lastRunTs, "2026-12-30T01:00:00.000Z");
    const attempts = readClusterAttemptsDoc(await opened.harness.snapshot(ClusterAttemptsDoc, BACKGROUND_CONTEXT));
    assert.equal(attempts["sig-a"]?.attempts, 2);
    const migration = await opened.harness.snapshot(MigrationDoc, BACKGROUND_CONTEXT);
    assert.equal(migration?.version, 1);

    writeFileSync(
      join(root, "evolution", "builder", "watch-state.json"),
      JSON.stringify({ lastCycleTs: "2026-12-31T00:00:00.000Z", deferredCount: 99 }),
    );
    await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, { root, paths, now });
    const triggerAgain = readTriggerState(await opened.harness.snapshot(TriggerStateDoc, BACKGROUND_CONTEXT));
    assert.equal(triggerAgain.lastCycleTs, "2026-12-30T00:00:00.000Z");
    assert.equal(triggerAgain.deferredCount, 4);
  } finally {
    await opened.close();
  }
});

test("recordClusterAttemptInMap resets attempts when evidence changes and caps backoff", () => {
  let attempts = recordClusterAttemptInMap({}, "sig", "rejected", ["a", "b"], 1000, 100);
  const firstHash = attempts["sig"]?.evidence_hash;
  assert.equal(attempts["sig"]?.attempts, 1);
  assert.equal(attempts["sig"]?.next_retry_at, new Date(1100).toISOString());
  attempts = recordClusterAttemptInMap(attempts, "sig", "rejected", ["a", "b"], 2000, 100);
  assert.equal(attempts["sig"]?.attempts, 2);
  assert.equal(attempts["sig"]?.next_retry_at, new Date(2200).toISOString());
  attempts = recordClusterAttemptInMap(attempts, "sig", "rejected", ["a", "c"], 4000, 100);
  assert.equal(attempts["sig"]?.attempts, 1);
  assert.notEqual(attempts["sig"]?.evidence_hash, firstHash);
});

test("processSpool keeps failed requests, removes successes and invalid files", async () => {
  const paths = tempPaths();
  mkdirSync(paths.controlDir, { recursive: true });
  const good = join(paths.controlDir, "1-good.json");
  const bad = join(paths.controlDir, "2-bad.json");
  const invalid = join(paths.controlDir, "3-invalid.json");
  const ts = "2026-12-31T00:00:00.000Z";
  writeFileSync(good, JSON.stringify({ id: "good", action: "stop", payload: {}, ts }));
  writeFileSync(bad, JSON.stringify({ id: "bad", action: "stop", payload: {}, ts }));
  writeFileSync(invalid, "{not json");

  const first = await processSpool(paths.controlDir, async (request) => {
    if (request.id === "bad") throw new Error("handler failed");
  });
  assert.deepEqual(first.processed.map((r) => r.id), ["good"]);
  assert.deepEqual(first.failed, ["2-bad.json"]);
  assert.deepEqual(first.invalid, ["3-invalid.json"]);
  assert.equal(existsSync(good), false);
  assert.equal(existsSync(invalid), false);
  assert.equal(existsSync(bad), true);

  const second = await processSpool(paths.controlDir, async () => undefined);
  assert.deepEqual(second.processed.map((r) => r.id), ["bad"]);
  assert.deepEqual(second.failed, []);
  assert.equal(existsSync(bad), false);
});

test("trigger state survives daemon restart without duplicate cycle", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2026-12-31T02:00:00.000Z");
  const now = () => nowMs;
  const sessionsDir = join(paths.home, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionFile = join(sessionsDir, "s1.jsonl");
  writeFileSync(sessionFile, sessionLines([{ role: "assistant", text: "Done." }]));
  writeFileSync(paths.ledgerPath, "");
  const build = (db: Awaited<ReturnType<typeof openNodeSqliteDatabase>>) => {
    const reflectTask = createReflectTask({ ledgerPath: paths.ledgerPath, sessionsDir });
    const clusterTask = createClusterTask({ ledgerPath: paths.ledgerPath });
    const triggerTask = createTriggerTask({ db, paths, root: paths.home, reflectTask, clusterTask });
    return [triggerTask, reflectTask, clusterTask];
  };

  const first = await openHarness(paths, build, now);
  let id = 0;
  try {
    await ensureEngineInitialized(first.harness, BACKGROUND_CONTEXT, { root: paths.home, paths, now });
    await first.harness.commit(async (tx) => {
      const config = await tx.doc(EngineConfigDoc);
      config.turnThreshold = 1;
      const reflect = await tx.doc(ReflectStateDoc);
      reflect.sessions = {
        [sessionFile]: { offset: 0, pendingTurns: 1, lastActivityTs: "2026-12-31T00:00:00.000Z" },
      };
    }, BACKGROUND_CONTEXT);
    id = await createRootTask(first.harness, first.root.id as never, first.tasks.get("mcness.trigger"));
    first.harness.resume();
    await waitFor(first.harness, id, (r) => r.state.status === "sleeping");
  } finally {
    await first.close();
  }

  const second = await openHarness(paths, build, now);
  try {
    await ensureEngineInitialized(second.harness, BACKGROUND_CONTEXT, { root: paths.home, paths, now });
    second.harness.resume();
    const record = await waitFor(second.harness, id, (r) => r.state.status === "sleeping");
    assert.equal(record.state.status, "sleeping");
    const trigger = readTriggerState(await second.harness.snapshot(TriggerStateDoc, BACKGROUND_CONTEXT));
    assert.equal(trigger.cycles, 1);
    assert.equal(trigger.lastCycleTs, new Date(nowMs).toISOString());
  } finally {
    await second.close();
  }
});

test("stop control ignores mismatched pid or token", async () => {
  const paths = tempPaths();
  const engine = await openEngineWriter(paths);
  const request = (payload: Record<string, unknown>): SpoolRequest => ({
    id: "r1",
    action: "stop",
    payload,
    ts: "2026-12-31T00:00:00.000Z",
  });
  try {
    assert.equal(
      await applyControlRequest(engine.db, request({ pid: 999, token: "abc" }), { pid: 1, token: "abc" }, () => 0),
      "ignored",
    );
    assert.equal(
      await applyControlRequest(engine.db, request({ pid: 1, token: "wrong" }), { pid: 1, token: "abc" }, () => 0),
      "ignored",
    );
    assert.equal(
      await applyControlRequest(engine.db, request({ pid: 1, token: "abc" }), { pid: 1, token: "abc" }, () => 0),
      "stop",
    );
  } finally {
    await engine.close();
  }
});

test("reflect task uses injected session adapter without scanning pi paths", async () => {
  const paths = tempPaths();
  const nowMs = Date.parse("2026-12-31T02:00:00.000Z");
  const now = () => nowMs;
  const sessionFile = join(paths.home, "fake-session.jsonl");
  writeFileSync(
    sessionFile,
    sessionLines([
      { role: "assistant", text: "Implemented." },
      { role: "user", text: "Why did you use mock?" },
    ]),
  );
  let calls = 0;
  const sessions = {
    name: "fake",
    listSessionFiles: () => {
      calls += 1;
      return [sessionFile];
    },
  };
  const opened = await openHarness(
    paths,
    () => [createReflectTask({ ledgerPath: paths.ledgerPath, sessions })],
    now,
  );
  try {
    await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, { root: paths.home, paths, now });
    const id = await createRootTask(opened.harness, opened.root.id as never, opened.tasks.get("mcness.reflect"));
    opened.harness.resume();
    const record = await waitFor(opened.harness, id, (r) => r.state.status === "terminal");
    if (record.state.status !== "terminal" || record.state.outcome.status !== "completed") {
      throw new Error("expected completed");
    }
    assert.equal(calls, 1);
    assert.equal(record.state.outcome.result.scannedFiles, 1);
    assert.equal(readFileSync(paths.ledgerPath, "utf8").trim().split("\n").length, 1);
  } finally {
    await opened.close();
  }
});
