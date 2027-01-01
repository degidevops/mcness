import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import { pruneArtifacts } from "../../builder/enforce/prune.ts";

export interface PruneTaskDeps {
  root?: string;
  piAgentRoot?: string;
}

export interface PruneTaskInput extends JsonObject {
  root?: string;
  piAgentRoot?: string;
  maxRegressions?: number;
  maxInactivityDays?: number;
}

export interface PruneTaskState {
  phase: "prune";
}

export interface PruneTaskResult {
  pruned_count: number;
  decommissioned: string[];
  reasons: string[];
}

export function createPruneTask(deps: PruneTaskDeps = {}) {
  return defineTask<PruneTaskInput, PruneTaskState, PruneTaskResult>({
    name: "mcness.prune",
    version: 1,
    initial: () => ({ phase: "prune" }),
    phases: {
      prune: async (task, runtime, context) => {
        const root = task.input.root ?? deps.root ?? process.cwd();
        const piAgentRoot = task.input.piAgentRoot ?? deps.piAgentRoot;
        const result = pruneArtifacts({
          ...(piAgentRoot ? { piAgentRoot } : {}),
          ...(task.input.maxRegressions !== undefined ? { maxRegressions: task.input.maxRegressions } : {}),
          ...(task.input.maxInactivityDays !== undefined
            ? { maxInactivityDays: task.input.maxInactivityDays }
            : {}),
          now: new Date(runtime.now()),
          registryPath: `${root}/evolution/reports/utility-registry.json`,
        });
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "completed",
              result: {
                pruned_count: result.pruned_count,
                decommissioned: result.decommissioned,
                reasons: result.reasons,
              },
            },
          }),
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "prune aborted" } }),
        context,
      );
    },
  });
}
