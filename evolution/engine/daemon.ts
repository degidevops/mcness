import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { Harness, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { createEngineModels } from "./models.ts";
import { createPiSessionAdapter } from "../adapters/pi/sessions.ts";
import { ensureCoreConfig } from "../core/model/importer.ts";
import type { EnginePaths } from "./storage.ts";
import { enginePaths, openDurableStorage, openEngineWriter } from "./storage.ts";
import type { SpoolRequest } from "./spool.ts";
import { ensureEngineInitialized } from "./init.ts";
import { createTriggerTask } from "./tasks/trigger.ts";
import { createReflectTask } from "./tasks/reflect.ts";
import { createClusterTask } from "./tasks/cluster.ts";
import { createIngestServiceTask } from "./tasks/service-ingest.ts";
import { createControlServiceTask, applyControlRequest } from "./tasks/service-control.ts";
import { createProposeTask } from "./tasks/propose.ts";
import { createAdmitTask } from "./tasks/admit.ts";
import { createGateTask } from "./tasks/gate.ts";
import { createSmokeTask } from "./tasks/smoke.ts";
import { createApplyTask } from "./tasks/apply.ts";
import { createPublishTask } from "./tasks/publish.ts";
import { createDeployTask } from "./tasks/deploy.ts";
import { createPruneTask } from "./tasks/prune.ts";
import { createCycleTask } from "./tasks/cycle.ts";

export interface DaemonPidFile {
  pid: number;
  startedAt: string;
  token: string;
}

export interface DaemonOptions {
  root?: string;
  paths?: EnginePaths;
  tickMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  once?: boolean;
}

export interface DaemonTickResult {
  stopped: boolean;
  control: SpoolRequest[];
  invalidControl: string[];
  signalsInserted: number;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readPidFile(pidPath: string): DaemonPidFile | null {
  if (!existsSync(pidPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pidPath, "utf8")) as Partial<DaemonPidFile>;
    if (typeof parsed.pid !== "number" || typeof parsed.startedAt !== "string") return null;
    return {
      pid: parsed.pid,
      startedAt: parsed.startedAt,
      token: typeof parsed.token === "string" ? parsed.token : "",
    };
  } catch {
    return null;
  }
}

export function daemonRunning(pidPath: string): DaemonPidFile | null {
  const pid = readPidFile(pidPath);
  if (!pid || !isAlive(pid.pid)) return null;
  return pid;
}

export async function applyControl(
  db: SqliteDatabase,
  requests: SpoolRequest[],
  now: () => number,
): Promise<boolean> {
  let stopped = false;
  for (const request of requests) {
    const result = await applyControlRequest(db, request, undefined, now);
    if (result === "stop") stopped = true;
  }
  return stopped;
}

async function waitUntilOnceDone(harness: Harness, context: Context, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const inspection = await harness.inspect(context);
    const live = new Set(inspection.tasks.map((task) => task.record.kind));
    if (!live.has("mcness.ingest") && !live.has("mcness.control")) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("daemon once timed out waiting for a tick");
}

export async function runDaemon(options: DaemonOptions = {}): Promise<void> {
  const root = options.root ?? process.cwd();
  const paths = options.paths ?? enginePaths(root);
  const tickMs = options.tickMs ?? 1000;
  const now = options.now ?? Date.now;

  const running = daemonRunning(paths.pidPath);
  if (running && running.pid !== process.pid) {
    throw new Error(`daemon already running (pid ${running.pid})`);
  }

  mkdirSync(dirname(paths.pidPath), { recursive: true });
  mkdirSync(paths.controlDir, { recursive: true });
  const token = randomUUID();
  writeFileSync(
    paths.pidPath,
    JSON.stringify({ pid: process.pid, startedAt: new Date(now()).toISOString(), token }),
  );

  const engine = await openEngineWriter(paths);
  const storage = await openDurableStorage(engine.db);
  const context = BACKGROUND_CONTEXT;
  let stopped = false;
  let resolveStop: (() => void) | null = null;
  const stopPromise = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const requestStop = (): void => {
    if (stopped) return;
    stopped = true;
    resolveStop?.();
  };
  const onAbort = (): void => requestStop();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let harness: Harness | null = null;
  try {
    ensureCoreConfig({ home: paths.home, root });
    const reflectTask = createReflectTask({
      ledgerPath: paths.ledgerPath,
      root,
      sessions: createPiSessionAdapter({ projectRoot: root }),
    });
    const clusterTask = createClusterTask({ ledgerPath: paths.ledgerPath });
    const proposeTask = createProposeTask({ root });
    const admitTask = createAdmitTask({ root });
    const gateTask = createGateTask({ root });
    const smokeTask = createSmokeTask();
    const applyTask = createApplyTask({ root, db: engine.db });
    const publishTask = createPublishTask({ root });
    const deployTask = createDeployTask({ root });
    const pruneTask = createPruneTask({ root });
    const cycleTask = createCycleTask({
      root,
      proposeTask,
      admitTask,
      gateTask,
      smokeTask,
      applyTask,
      publishTask,
      deployTask,
      pruneTask,
    });
    const triggerTask = createTriggerTask({
      db: engine.db,
      paths,
      root,
      reflectTask,
      clusterTask,
      cycleTask,
      onFatal: requestStop,
    });
    const ingestTask = createIngestServiceTask({ db: engine.db, paths, tickMs, once: options.once });
    const controlTask = createControlServiceTask({
      db: engine.db,
      paths,
      tickMs,
      pid: process.pid,
      token,
      onStop: requestStop,
      once: options.once,
      root,
      applyTask,
      publishTask,
    });
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "mcness-engine",
        tasks: [
          triggerTask,
          reflectTask,
          clusterTask,
          ingestTask,
          controlTask,
          proposeTask,
          admitTask,
          gateTask,
          smokeTask,
          applyTask,
          publishTask,
          deployTask,
          pruneTask,
          cycleTask,
        ],
      }),
    );
    harness = await Harness.open(
      storage,
      {
        models: createEngineModels(),
        registry,
        now,
        onReport: (report) => {
          const detail = report.error instanceof Error ? report.error.stack ?? report.error.message : String(report.error);
          process.stderr.write(`[mcness] ${report.info.kind}: ${detail}\n`);
        },
      },
      context,
    );
    const rootConversation = await harness.root(context);
    await ensureEngineInitialized(harness, context, { root, paths, now });

    const inspection = await harness.inspect(context);
    const liveRootKinds = new Set(
      inspection.tasks.filter((task) => task.record.owner === undefined).map((task) => task.record.kind),
    );
    const conversationOwnership = { kind: "conversation" as const };
    await harness.commit(async (tx) => {
      if (!liveRootKinds.has("mcness.ingest")) {
        await tx.createTask(ingestTask, {}, {
          ownership: conversationOwnership,
          conversationId: rootConversation.id,
          background: true,
        });
      }
      if (!liveRootKinds.has("mcness.control")) {
        await tx.createTask(controlTask, {}, {
          ownership: conversationOwnership,
          conversationId: rootConversation.id,
          background: true,
        });
      }
      if (!options.once && !liveRootKinds.has("mcness.trigger")) {
        await tx.createTask(triggerTask, {}, {
          ownership: conversationOwnership,
          conversationId: rootConversation.id,
        });
      }
    }, context);
    harness.resume();

    if (options.once) {
      await waitUntilOnceDone(harness, context, 10_000);
      return;
    }
    await stopPromise;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (harness) await harness.close(context);
    await engine.close();
    const current = readPidFile(paths.pidPath);
    if (current?.pid === process.pid) rmSync(paths.pidPath, { force: true });
  }
}

export function summarizeDaemon(paths: EnginePaths): { pid: DaemonPidFile | null; alive: boolean } {
  const pid = readPidFile(paths.pidPath);
  return { pid, alive: pid ? isAlive(pid.pid) : false };
}
