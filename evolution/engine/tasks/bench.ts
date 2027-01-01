import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import { runBench, type BenchRunSummary } from "../../builder/run-bench.ts";

export interface BenchTaskDeps {
  root?: string;
  runBenchImpl?: (gitRef: string, root: string) => Promise<BenchRunSummary>;
}

export interface BenchTaskInput extends JsonObject {
  gitRef?: string;
  root?: string;
}

export interface BenchTaskState {
  phase: "run";
}

export function createBenchTask(deps: BenchTaskDeps = {}) {
  const runBenchImpl = deps.runBenchImpl ?? runBench;
  return defineTask<BenchTaskInput, BenchTaskState, BenchRunSummary, Record<string, never>>({
    name: "mcness.bench",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        try {
          const summary = await runBenchImpl(
            task.input.gitRef ?? "HEAD",
            task.input.root ?? deps.root ?? process.cwd(),
          );
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: summary } }),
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
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "bench aborted" } }),
        context,
      );
    },
  });
}
