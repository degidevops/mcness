import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { admitCandidate, type CycleAdmissionState } from "../../builder/enforce/admit.ts";
import { proposalFromJson } from "../proposal-json.ts";

export interface AdmitTaskDeps {
  root?: string;
}

export interface AdmitCycleStateJson {
  patchesAttemptedThisCycle: number;
  patchesAppliedThisWeek: number;
  tokensUsedThisCycle?: number;
  tokensUsedThisWeek?: number;
  wallTimeMinutes?: number;
  cyclesToday?: number;
  lastCycleTs?: string | null;
  nowMs?: number;
}

export interface AdmitTaskInput extends JsonObject {
  proposal: JsonValue;
  cycleState: AdmitCycleStateJson;
  root?: string;
  dryRun?: boolean;
}

export interface AdmitTaskState {
  phase: "run";
}

export interface AdmitTaskResult {
  admitted: boolean;
  deferred?: boolean;
  reasons: string[];
}

export function createAdmitTask(deps: AdmitTaskDeps = {}) {
  return defineTask<AdmitTaskInput, AdmitTaskState, AdmitTaskResult, Record<string, never>>({
    name: "mcness.admit",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const proposal = proposalFromJson(task.input.proposal);
        if (!proposal) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: { admitted: false, reasons: ["Invalid proposal payload"] },
              },
            }),
            context,
          );
          return;
        }
        const cycleState: CycleAdmissionState = {
          patchesAttemptedThisCycle: task.input.cycleState.patchesAttemptedThisCycle,
          patchesAppliedThisWeek: task.input.cycleState.patchesAppliedThisWeek,
          ...(task.input.cycleState.tokensUsedThisCycle !== undefined
            ? { tokensUsedThisCycle: task.input.cycleState.tokensUsedThisCycle }
            : {}),
          ...(task.input.cycleState.tokensUsedThisWeek !== undefined
            ? { tokensUsedThisWeek: task.input.cycleState.tokensUsedThisWeek }
            : {}),
          ...(task.input.cycleState.wallTimeMinutes !== undefined
            ? { wallTimeMinutes: task.input.cycleState.wallTimeMinutes }
            : {}),
          ...(task.input.cycleState.cyclesToday !== undefined
            ? { cyclesToday: task.input.cycleState.cyclesToday }
            : {}),
          ...(task.input.cycleState.lastCycleTs !== undefined
            ? { lastCycleTs: task.input.cycleState.lastCycleTs }
            : {}),
          ...(task.input.cycleState.nowMs !== undefined
            ? { nowMs: task.input.cycleState.nowMs }
            : {}),
        };
        const result = admitCandidate(proposal, cycleState, task.input.root ?? deps.root ?? process.cwd(), {
          ...(task.input.dryRun !== undefined ? { dryRun: task.input.dryRun } : {}),
        });
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "completed",
              result: {
                admitted: result.admitted,
                ...(result.deferred !== undefined ? { deferred: result.deferred } : {}),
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
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "admit aborted" } }),
        context,
      );
    },
  });
}
