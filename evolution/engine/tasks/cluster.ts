import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import { clusterSignals, readLedger, type SignalCluster } from "../../builder/cluster.ts";

export interface ClusterTaskDeps {
  ledgerPath: string;
}

export interface ClusterTaskInput extends JsonObject {
  minOccurrences?: number;
  windowMs?: number;
}

export interface ClusterTaskState {
  phase: "run";
}

export interface ClusterTaskResult {
  clusters: SignalCluster[];
  clustersFound: number;
  qualifying: number;
  minOccurrences: number;
  createdAt: string;
}

export function createClusterTask(deps: ClusterTaskDeps) {
  return defineTask<ClusterTaskInput, ClusterTaskState, ClusterTaskResult>({
    name: "mcness.cluster",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        try {
          const entries = readLedger(deps.ledgerPath);
          const minOccurrences = task.input.minOccurrences ?? 2;
          const windowMs = task.input.windowMs;
          const clusters = clusterSignals(entries, minOccurrences, {
            ...(typeof windowMs === "number" ? { windowMs } : {}),
            nowMs: runtime.now(),
          });
          const result: ClusterTaskResult = {
            clusters,
            clustersFound: clusters.length,
            qualifying: clusters.filter((cluster) => cluster.qualifies_for_patch).length,
            minOccurrences,
            createdAt: new Date(runtime.now()).toISOString(),
          };
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result } }),
            context,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
            context,
          );
        }
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "cluster aborted" } }),
        context,
      );
    },
  });
}
