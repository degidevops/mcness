import { defineDoc, type JsonObject, type JsonValue } from "@earendil-works/pi-durable";
import { DEFAULTS } from "../ledger/core.ts";
import type { ReflectState } from "../builder/reflect.ts";
import type { ClusterAttemptMap } from "../builder/cluster-attempts.ts";
import type { SignalCluster } from "../builder/cluster.ts";

export interface EngineConfigDocValue extends JsonObject {
  idleMinutes: number;
  turnThreshold: number;
  fallbackHours: number;
  pollMinutes: number;
}

export interface TriggerStateDocValue extends JsonObject {
  lastCycleTs: string | null;
  lastCycleAt: string | null;
  lastPollAt: string | null;
  lastError: string | null;
  cycles: number;
  deferredCount: number;
  lastReflectTaskId: number | null;
  lastClusterTaskId: number | null;
  lastClusterSnapshotId: number | null;
  lastReasons: string[];
  lastSnapshotAt: string | null;
}

export interface ReflectStateDocValue extends JsonObject {
  sessions: JsonValue;
  lastRunTs: string;
}

export interface ClusterSnapshotDocValue extends JsonObject {
  taskId: number | null;
  createdAt: string;
  clustersFound: number;
  qualifying: number;
  clusters: JsonValue;
}

export interface ClusterAttemptsDocValue extends JsonObject {
  attempts: JsonValue;
}

export interface MigrationDocValue extends JsonObject {
  version: number;
  legacyImportedAt: string;
}

export function defaultEngineConfig(): EngineConfigDocValue {
  return {
    idleMinutes: DEFAULTS.idleMinutes,
    turnThreshold: DEFAULTS.turnThreshold,
    fallbackHours: DEFAULTS.fallbackHours,
    pollMinutes: 1,
  };
}

export function defaultTriggerState(): TriggerStateDocValue {
  return {
    lastCycleTs: null,
    lastCycleAt: null,
    lastPollAt: null,
    lastError: null,
    cycles: 0,
    deferredCount: 0,
    lastReflectTaskId: null,
    lastClusterTaskId: null,
    lastClusterSnapshotId: null,
    lastReasons: [],
    lastSnapshotAt: null,
  };
}

export function defaultReflectStateDoc(): ReflectStateDocValue {
  return { sessions: {}, lastRunTs: "" };
}

export function defaultClusterSnapshotDoc(): ClusterSnapshotDocValue {
  return { taskId: null, createdAt: "", clustersFound: 0, qualifying: 0, clusters: [] };
}

export function defaultClusterAttemptsDoc(): ClusterAttemptsDocValue {
  return { attempts: {} };
}

export function defaultMigrationDoc(): MigrationDocValue {
  return { version: 1, legacyImportedAt: "" };
}

export const EngineConfigDoc = defineDoc<EngineConfigDocValue>({
  kind: "mcness.config",
  version: 1,
  scope: "session",
  initial: defaultEngineConfig,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export const TriggerStateDoc = defineDoc<TriggerStateDocValue>({
  kind: "mcness.trigger",
  version: 1,
  scope: "session",
  initial: defaultTriggerState,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export const ReflectStateDoc = defineDoc<ReflectStateDocValue>({
  kind: "mcness.reflect",
  version: 1,
  scope: "session",
  initial: defaultReflectStateDoc,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export const ClusterSnapshotDoc = defineDoc<ClusterSnapshotDocValue>({
  kind: "mcness.cluster-snapshot",
  version: 1,
  scope: "session",
  initial: defaultClusterSnapshotDoc,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export const ClusterAttemptsDoc = defineDoc<ClusterAttemptsDocValue>({
  kind: "mcness.cluster-attempts",
  version: 1,
  scope: "session",
  initial: defaultClusterAttemptsDoc,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export const MigrationDoc = defineDoc<MigrationDocValue>({
  kind: "mcness.migration",
  version: 1,
  scope: "session",
  initial: defaultMigrationDoc,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export function toJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function readConfig(value: EngineConfigDocValue | undefined): EngineConfigDocValue {
  const base = defaultEngineConfig();
  if (!value) return base;
  return {
    idleMinutes: typeof value.idleMinutes === "number" ? value.idleMinutes : base.idleMinutes,
    turnThreshold: typeof value.turnThreshold === "number" ? value.turnThreshold : base.turnThreshold,
    fallbackHours: typeof value.fallbackHours === "number" ? value.fallbackHours : base.fallbackHours,
    pollMinutes: typeof value.pollMinutes === "number" ? value.pollMinutes : base.pollMinutes,
  };
}

export function readTriggerState(value: TriggerStateDocValue | undefined): TriggerStateDocValue {
  const base = defaultTriggerState();
  if (!value) return base;
  return {
    lastCycleTs: typeof value.lastCycleTs === "string" ? value.lastCycleTs : null,
    lastCycleAt: typeof value.lastCycleAt === "string" ? value.lastCycleAt : null,
    lastPollAt: typeof value.lastPollAt === "string" ? value.lastPollAt : null,
    lastError: typeof value.lastError === "string" ? value.lastError : null,
    cycles: typeof value.cycles === "number" ? value.cycles : 0,
    deferredCount: typeof value.deferredCount === "number" ? value.deferredCount : 0,
    lastReflectTaskId: typeof value.lastReflectTaskId === "number" ? value.lastReflectTaskId : null,
    lastClusterTaskId: typeof value.lastClusterTaskId === "number" ? value.lastClusterTaskId : null,
    lastClusterSnapshotId: typeof value.lastClusterSnapshotId === "number" ? value.lastClusterSnapshotId : null,
    lastReasons: Array.isArray(value.lastReasons) ? value.lastReasons.filter((r): r is string => typeof r === "string") : [],
    lastSnapshotAt: typeof value.lastSnapshotAt === "string" ? value.lastSnapshotAt : null,
  };
}

export function readReflectStateDoc(value: ReflectStateDocValue | undefined): ReflectState {
  if (!value || typeof value.sessions !== "object" || value.sessions === null || Array.isArray(value.sessions)) {
    return { sessions: {}, lastRunTs: "" };
  }
  return {
    sessions: value.sessions as unknown as ReflectState["sessions"],
    lastRunTs: typeof value.lastRunTs === "string" ? value.lastRunTs : "",
  };
}

export function readClusterSnapshot(value: ClusterSnapshotDocValue | undefined): {
  taskId: number | null;
  createdAt: string;
  clustersFound: number;
  qualifying: number;
  clusters: SignalCluster[];
} {
  const base = defaultClusterSnapshotDoc();
  if (!value) return { ...base, clusters: [] };
  return {
    taskId: typeof value.taskId === "number" ? value.taskId : null,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : "",
    clustersFound: typeof value.clustersFound === "number" ? value.clustersFound : 0,
    qualifying: typeof value.qualifying === "number" ? value.qualifying : 0,
    clusters: Array.isArray(value.clusters) ? (value.clusters as unknown as SignalCluster[]) : [],
  };
}

export function readClusterAttemptsDoc(value: ClusterAttemptsDocValue | undefined): ClusterAttemptMap {
  if (!value || typeof value.attempts !== "object" || value.attempts === null || Array.isArray(value.attempts)) return {};
  return value.attempts as unknown as ClusterAttemptMap;
}
