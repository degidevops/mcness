import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import type { CandidateProposal } from "../../builder/strategy/propose.ts";
import { evaluateInIsolatedWorktree, type WorktreeGateOptions, type WorktreeGateResult } from "../../builder/enforce/worktree-gate.ts";
import { runBench, type BenchRunSummary } from "../../builder/run-bench.ts";
import { proposalFromJson } from "../proposal-json.ts";

export interface GateTaskDeps {
  root?: string;
  noiseBand?: number;
  runBenchImpl?: (gitRef: string, root: string) => Promise<BenchRunSummary>;
  evaluateImpl?: (
    baselineSummary: BenchRunSummary,
    proposal: CandidateProposal,
    options?: WorktreeGateOptions,
  ) => Promise<WorktreeGateResult>;
}

export interface GateTaskInput extends JsonObject {
  proposal: JsonValue;
  root?: string;
  noiseBand?: number;
}

export interface GateTaskState {
  phase: "run";
}

export interface GateTaskResult {
  passed: boolean;
  reasons: string[];
  before_score: number;
  after_score: number;
  worktreeCleaned: boolean;
  error?: string;
}

export function createGateTask(deps: GateTaskDeps = {}) {
  const runBenchImpl = deps.runBenchImpl ?? runBench;
  const evaluateImpl = deps.evaluateImpl ?? evaluateInIsolatedWorktree;
  return defineTask<GateTaskInput, GateTaskState, GateTaskResult, Record<string, never>>({
    name: "mcness.gate",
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
                result: {
                  passed: false,
                  reasons: ["Invalid proposal payload"],
                  before_score: 0,
                  after_score: 0,
                  worktreeCleaned: true,
                },
              },
            }),
            context,
          );
          return;
        }
        const root = task.input.root ?? deps.root ?? process.cwd();
        try {
          const baseline = await runBenchImpl("HEAD", root);
          const result = await evaluateImpl(baseline, proposal, {
            repoRoot: root,
            noiseBand: task.input.noiseBand ?? deps.noiseBand ?? 0,
          });
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  passed: result.decision.passed,
                  reasons: result.decision.reasons,
                  before_score: result.decision.before_score,
                  after_score: result.decision.after_score,
                  worktreeCleaned: result.worktreeCleaned,
                  ...(result.error ? { error: result.error } : {}),
                },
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
                result: {
                  passed: false,
                  reasons: [`Gate execution failed: ${message}`],
                  before_score: 0,
                  after_score: 0,
                  worktreeCleaned: false,
                  error: message,
                },
              },
            }),
            context,
          );
        }
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "gate aborted" } }),
        context,
      );
    },
  });
}
