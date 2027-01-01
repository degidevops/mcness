import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import {
  ClusterAttemptsDoc,
  EngineConfigDoc,
  MigrationDoc,
  ReflectStateDoc,
  TriggerStateDoc,
  defaultClusterAttemptsDoc,
  defaultEngineConfig,
  defaultReflectStateDoc,
  defaultTriggerState,
  toJsonValue,
  type ClusterAttemptsDocValue,
  type ReflectStateDocValue,
  type TriggerStateDocValue,
} from "./docs.ts";
import type { EnginePaths } from "./storage.ts";

export interface InitOptions {
  root: string;
  paths: EnginePaths;
  now?: () => number;
}

function readJsonFile(path: string): unknown {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function legacyWatchState(root: string): { lastCycleTs: string | null; deferredCount: number } | null {
  const raw = readJsonFile(join(root, "evolution", "builder", "watch-state.json"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  return {
    lastCycleTs: typeof record.lastCycleTs === "string" ? record.lastCycleTs : null,
    deferredCount: typeof record.deferredCount === "number" && Number.isFinite(record.deferredCount)
      ? Math.max(0, Math.trunc(record.deferredCount))
      : 0,
  };
}

function legacyReflectState(path: string): ReflectStateDocValue | null {
  const raw = readJsonFile(path);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.sessions !== "object" || record.sessions === null || Array.isArray(record.sessions)) return null;
  return {
    sessions: toJsonValue(record.sessions) as ReflectStateDocValue["sessions"],
    lastRunTs: typeof record.lastRunTs === "string" ? record.lastRunTs : "",
  };
}

function legacyClusterAttempts(root: string): ClusterAttemptsDocValue | null {
  const raw = readJsonFile(join(root, "evolution", "reports", "cluster-attempts.json"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  return { attempts: toJsonValue(raw) };
}

export async function ensureEngineInitialized(
  harness: Harness,
  context: Context,
  options: InitOptions,
): Promise<void> {
  const { root, paths } = options;
  const now = options.now ?? Date.now;
  const config = await harness.snapshot(EngineConfigDoc, context);
  const trigger = await harness.snapshot(TriggerStateDoc, context);
  const reflect = await harness.snapshot(ReflectStateDoc, context);
  const attempts = await harness.snapshot(ClusterAttemptsDoc, context);
  const migration = await harness.snapshot(MigrationDoc, context);
  if (config && trigger && reflect && attempts && migration) return;

  const markerAbsent = !migration;
  const reflectStatePath =
    process.env.MCNESS_REFLECT_STATE_PATH ?? join(dirname(paths.ledgerPath), "reflect-state.json");
  const legacyWatch = markerAbsent ? legacyWatchState(root) : null;
  const legacyReflect = markerAbsent ? legacyReflectState(reflectStatePath) : null;
  const legacyAttempts = markerAbsent ? legacyClusterAttempts(root) : null;

  const importedTrigger: TriggerStateDocValue = legacyWatch
    ? {
        ...defaultTriggerState(),
        lastCycleTs: legacyWatch.lastCycleTs,
        lastCycleAt: legacyWatch.lastCycleTs,
        deferredCount: legacyWatch.deferredCount,
      }
    : defaultTriggerState();

  await harness.commit(async (tx) => {
    if (!config) {
      const doc = await tx.doc(EngineConfigDoc);
      Object.assign(doc, defaultEngineConfig());
    }
    if (!trigger) {
      const doc = await tx.doc(TriggerStateDoc);
      Object.assign(doc, importedTrigger);
    }
    if (!reflect) {
      const doc = await tx.doc(ReflectStateDoc);
      Object.assign(doc, legacyReflect ?? defaultReflectStateDoc());
    }
    if (!attempts) {
      const doc = await tx.doc(ClusterAttemptsDoc);
      Object.assign(doc, legacyAttempts ?? defaultClusterAttemptsDoc());
    }
    if (!migration) {
      const doc = await tx.doc(MigrationDoc);
      doc.version = 1;
      doc.legacyImportedAt = new Date(now()).toISOString();
    }
  }, context);
}
