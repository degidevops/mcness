import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import { executeRollback } from "../../builder/enforce/rollback.ts";

export interface RollbackTaskDeps {
  root?: string;
}

export interface RollbackTaskInput extends JsonObject {
  reason: string;
  root?: string;
}

export interface RollbackTaskState {
  phase: "rollback";
}

export interface RollbackTaskResult {
  rolled_back: boolean;
  target_commit?: string;
  reverted_patch_id?: string;
  reason?: string;
}

export function createRollbackTask(deps: RollbackTaskDeps = {}) {
  return defineTask<RollbackTaskInput, RollbackTaskState, RollbackTaskResult>({
    name: "mcness.rollback",
    version: 1,
    initial: () => ({ phase: "rollback" }),
    phases: {
      rollback: async (task, runtime, context) => {
        const root = task.input.root ?? deps.root ?? process.cwd();
        const result = executeRollback(task.input.reason, root);
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "completed",
              result: {
                rolled_back: result.rolled_back,
                ...(result.target_commit ? { target_commit: result.target_commit } : {}),
                ...(result.reverted_patch_id ? { reverted_patch_id: result.reverted_patch_id } : {}),
                ...(result.reason ? { reason: result.reason } : {}),
              },
            },
          }),
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "rollback aborted" } }),
        context,
      );
    },
  });
}
