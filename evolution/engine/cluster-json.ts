import type { JsonObject, JsonValue } from "@earendil-works/chord/json";
import type { SignalCluster } from "../builder/cluster.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function clusterToJson(cluster: SignalCluster): JsonObject {
  return {
    signature: cluster.signature,
    type: cluster.type,
    count: cluster.count,
    first_seen: cluster.first_seen,
    last_seen: cluster.last_seen,
    sample_details: JSON.parse(JSON.stringify(cluster.sample_details)) as JsonValue,
    ...(cluster.swarm_contexts
      ? { swarm_contexts: JSON.parse(JSON.stringify(cluster.swarm_contexts)) as JsonValue }
      : {}),
    qualifies_for_patch: cluster.qualifies_for_patch,
  };
}

export function clusterFromJson(value: JsonValue | undefined): SignalCluster | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.signature !== "string" || typeof value.type !== "string") return undefined;
  if (typeof value.count !== "number" || typeof value.first_seen !== "string") return undefined;
  if (typeof value.last_seen !== "string" || typeof value.qualifies_for_patch !== "boolean") return undefined;
  if (!Array.isArray(value.sample_details) || !value.sample_details.every(isRecord)) return undefined;
  if (
    value.swarm_contexts !== undefined &&
    (!Array.isArray(value.swarm_contexts) || !value.swarm_contexts.every(isRecord))
  ) {
    return undefined;
  }
  return {
    signature: value.signature,
    type: value.type,
    count: value.count,
    first_seen: value.first_seen,
    last_seen: value.last_seen,
    sample_details: value.sample_details.map((item) => ({ ...item })),
    ...(Array.isArray(value.swarm_contexts)
      ? { swarm_contexts: value.swarm_contexts.map((item) => ({ ...item })) }
      : {}),
    qualifies_for_patch: value.qualifies_for_patch,
  };
}
