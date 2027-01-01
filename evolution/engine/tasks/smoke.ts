import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { runSmokeTest, type SmokeRunner } from "../../builder/enforce/smoke.ts";
import { proposalFromJson } from "../proposal-json.ts";

export interface SmokeTaskDeps {
  smokeRunner?: SmokeRunner;
}

export interface SmokeTaskInput extends JsonObject {
  proposal: JsonValue;
}

export interface SmokeTaskState {
  phase: "run";
}

export interface SmokeTaskResult {
  passed: boolean;
  reasons: string[];
}

export function createSmokeTask(deps: SmokeTaskDeps = {}) {
  return defineTask<SmokeTaskInput, SmokeTaskState, SmokeTaskResult, Record<string, never>>({
    name: "mcness.smoke",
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
                result: { passed: false, reasons: ["Invalid proposal payload"] },
              },
            }),
            context,
          );
          return;
        }
        try {
          const result = runSmokeTest(proposal, deps.smokeRunner);
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: { passed: result.passed, reasons: result.reasons },
              },
            }),
            context,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: { passed: false, reasons: [`Smoke execution failed: ${message}`] },
              },
            }),
            context,
          );
        }
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "smoke aborted" } }),
        context,
      );
    },
  });
}
