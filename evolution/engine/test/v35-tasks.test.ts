import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  Harness,
  createRegistry,
  defineExtension,
  type AnyTask,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { openDurableStorage, openEngineWriter, type EnginePaths } from "../storage.ts";
import { createProposeTask, type ProposalRole, type RoleCompletion } from "../tasks/propose.ts";
import { createAdmitTask } from "../tasks/admit.ts";
import { createBenchTask } from "../tasks/bench.ts";
import { createSmokeTask } from "../tasks/smoke.ts";
import { createGateTask } from "../tasks/gate.ts";
import { clusterToJson } from "../cluster-json.ts";
import { proposalToJson } from "../proposal-json.ts";
import type { SignalCluster } from "../../builder/cluster.ts";
import type { CandidateProposal } from "../../builder/strategy/propose.ts";
import type { BenchRunSummary } from "../../builder/run-bench.ts";
import type { CallResult } from "../model-router.ts";

function tempPaths(): EnginePaths {
  const home = mkdtempSync(join(tmpdir(), "mcness-v35-"));
  return {
    home,
    dbPath: join(home, "engine.sqlite"),
    controlDir: join(home, "control"),
    ledgerPath: join(home, "signals.jsonl"),
    pidPath: join(home, "daemon.pid"),
    logPath: join(home, "daemon.log"),
  };
}

async function runTask(tasks: AnyTask[], task: AnyTask, input: Record<string, unknown>) {
  const paths = tempPaths();
  const engine = await openEngineWriter(paths);
  const storage = await openDurableStorage(engine.db);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "mcness-v35-test", tasks }));
  const harness = await Harness.open(
    storage,
    { models: createModels(), registry, now: () => Date.now() },
    BACKGROUND_CONTEXT,
  );
  try {
    const root = await harness.root(BACKGROUND_CONTEXT);
    const id = await harness.commit(
      (tx) =>
        tx.createTask(task, input, {
          ownership: { kind: "conversation" },
          conversationId: root.id as never,
        }),
      BACKGROUND_CONTEXT,
    );
    harness.resume();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const record = await harness.getTask(id, BACKGROUND_CONTEXT);
      if (record?.state.status === "terminal") {
        return record as TaskRecord<unknown, unknown, unknown>;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("task did not reach terminal state");
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await engine.close();
  }
}

function testCluster(): SignalCluster {
  return {
    signature: "sig-abc123",
    type: "tool_error",
    count: 3,
    first_seen: "2026-12-31T00:00:00.000Z",
    last_seen: "2026-12-31T00:10:00.000Z",
    sample_details: [{ detail: "ENOENT while reading src/foo.ts" }],
    qualifies_for_patch: true,
  };
}

function validProposal(cluster: SignalCluster): CandidateProposal {
  return {
    id: "cand-test-1",
    target_layer: "L3",
    trigger_signature: cluster.signature,
    title: "Guard missing src/foo.ts path",
    description: "Handle ENOENT from src/foo.ts before reading the file",
    explanation: "The failure comes from an unguarded read of src/foo.ts",
    changes: [
      {
        path: "skills/test-guard/SKILL.md",
        action: "create",
        content:
          "---\nname: test-guard\ndescription: Guard src/foo.ts reads\n---\n" +
          "When `src/foo.ts` raises `ENOENT`, check the path before reading it. " +
          "Run `node --test` and inspect the exact `ENOENT` token in the output to confirm the guard path executes. " +
          "Keep the check local to `src/foo.ts` and never suppress unrelated failures in the same run.",
      },
    ],
  };
}

function terminalResult(record: TaskRecord<unknown, unknown, unknown>): unknown {
  if (record.state.status !== "terminal") throw new Error("task not terminal");
  if (record.state.outcome.status !== "completed") {
    throw new Error(`task outcome was ${record.state.outcome.status}`);
  }
  return record.state.outcome.result;
}

test("propose task: three direct role calls produce a grounded proposal", async () => {
  const cluster = testCluster();
  const proposal = validProposal(cluster);
  const roles: ProposalRole[] = [];
  const task = createProposeTask({
    root: process.cwd(),
    callModel: async (role): Promise<CallResult<RoleCompletion>> => {
      roles.push(role);
      if (role === "researcher") return { ok: true, value: { text: "Root cause is src/foo.ts", tokens: 10 } };
      if (role === "planner") return { ok: true, value: { text: JSON.stringify(proposal), tokens: 20 } };
      return { ok: true, value: { text: JSON.stringify(proposal), tokens: 30 } };
    },
  });
  const record = await runTask([task], task, { cluster: clusterToJson(cluster) });
  const result = terminalResult(record) as { proposal: unknown; tokensUsed: number; modelCalls: number };
  assert.deepEqual(roles, ["researcher", "planner", "reviewer"]);
  assert.equal(result.tokensUsed, 60);
  assert.equal(result.modelCalls, 3);
  assert.ok(result.proposal);
});

test("propose task: quality gate rejects boilerplate proposal without spawning pi", async () => {
  const cluster = testCluster();
  const bad: CandidateProposal = {
    ...validProposal(cluster),
    changes: [
      {
        path: "skills/test-guard/SKILL.md",
        action: "create",
        content:
          "---\nname: test-guard\ndescription: Bad guidance\n---\n" +
          "Investigate the exact failed operation, reproduce it, identify the root cause, " +
          "apply the smallest layer 3 correction and rerun the full benchmark gate with more words " +
          "to satisfy the minimum length and word count requirements for this skill body.",
      },
    ],
  };
  const task = createProposeTask({
    root: process.cwd(),
    callModel: async (role): Promise<CallResult<RoleCompletion>> => {
      if (role === "researcher") return { ok: true, value: { text: "src/foo.ts", tokens: 1 } };
      if (role === "planner") return { ok: true, value: { text: JSON.stringify(bad), tokens: 1 } };
      return { ok: true, value: { text: JSON.stringify(bad), tokens: 1 } };
    },
  });
  const record = await runTask([task], task, { cluster: clusterToJson(cluster) });
  const result = terminalResult(record) as { proposal: unknown; reason?: string };
  assert.equal(result.proposal, null);
  assert.match(result.reason ?? "", /^quality_rejected:/);
});

test("propose task: non-qualifying cluster makes no model calls", async () => {
  const cluster = { ...testCluster(), qualifies_for_patch: false };
  let calls = 0;
  const task = createProposeTask({
    root: process.cwd(),
    callModel: async (): Promise<CallResult<RoleCompletion>> => {
      calls += 1;
      return { ok: true, value: { text: "unexpected", tokens: 1 } };
    },
  });
  const record = await runTask([task], task, { cluster: clusterToJson(cluster) });
  const result = terminalResult(record) as { proposal: unknown; reason?: string };
  assert.equal(calls, 0);
  assert.equal(result.proposal, null);
  assert.equal(result.reason, "cluster_not_qualifying");
});

test("admit task: admits valid proposal and defers when cycle capacity is exhausted", async () => {
  const proposal = validProposal(testCluster());
  const task = createAdmitTask({ root: process.cwd() });
  const baseState = {
    patchesAttemptedThisCycle: 0,
    patchesAppliedThisWeek: 0,
    tokensUsedThisCycle: 0,
    tokensUsedThisWeek: 0,
    wallTimeMinutes: 0,
    cyclesToday: 0,
    lastCycleTs: null,
    nowMs: Date.now(),
  };
  const admittedRecord = await runTask([task], task, {
    proposal: proposalToJson(proposal),
    cycleState: baseState,
    dryRun: true,
  });
  const admitted = terminalResult(admittedRecord) as { admitted: boolean };
  assert.equal(admitted.admitted, true);

  const deferredRecord = await runTask([task], task, {
    proposal: proposalToJson(proposal),
    cycleState: { ...baseState, patchesAttemptedThisCycle: 999 },
    dryRun: true,
  });
  const deferred = terminalResult(deferredRecord) as { admitted: boolean; deferred?: boolean };
  assert.equal(deferred.admitted, false);
  assert.equal(deferred.deferred, true);
});

test("bench task: returns full bench summary from runner", async () => {
  const summary: BenchRunSummary = {
    timestamp: "2026-12-31T00:00:00.000Z",
    git_ref: "HEAD",
    total_tasks: 1,
    passed_tasks: 1,
    pass_rate: 1,
    overall_score: 1,
    results: [{ id: "a", category: "suite", pass: true, score: 1 }],
  };
  let calledWith: [string, string] | undefined;
  const task = createBenchTask({
    runBenchImpl: async (gitRef, root) => {
      calledWith = [gitRef, root];
      return summary;
    },
  });
  const record = await runTask([task], task, { gitRef: "HEAD", root: "/tmp/work" });
  assert.deepEqual(terminalResult(record), summary);
  assert.deepEqual(calledWith, ["HEAD", "/tmp/work"]);
});

test("smoke task: delegates to smoke runner and reports failure", async () => {
  const proposal = validProposal(testCluster());
  let argsSeen: string[] = [];
  const passing = createSmokeTask({
    smokeRunner: (command, args) => {
      argsSeen = [command, ...args];
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  const passRecord = await runTask([passing], passing, { proposal: proposalToJson(proposal) });
  const passResult = terminalResult(passRecord) as { passed: boolean };
  assert.equal(passResult.passed, true);
  assert.ok(argsSeen.includes("--no-skills"));

  const failing = createSmokeTask({
    smokeRunner: () => ({ status: 1, stdout: "", stderr: "Error: runtime exploded" }),
  });
  const failRecord = await runTask([failing], failing, { proposal: proposalToJson(proposal) });
  const failResult = terminalResult(failRecord) as { passed: boolean; reasons: string[] };
  assert.equal(failResult.passed, false);
  assert.ok(failResult.reasons.some((reason) => reason.includes("runtime exploded")));
});

test("gate task: runs baseline bench then isolated worktree gate", async () => {
  const proposal = validProposal(testCluster());
  const baseline: BenchRunSummary = {
    timestamp: "2026-12-31T00:00:00.000Z",
    git_ref: "HEAD",
    total_tasks: 1,
    passed_tasks: 1,
    pass_rate: 1,
    overall_score: 0.8,
    results: [{ id: "a", category: "suite", pass: true, score: 0.8 }],
  };
  let evaluated = false;
  const task = createGateTask({
    runBenchImpl: async () => baseline,
    evaluateImpl: async (before, candidate, options) => {
      evaluated = true;
      assert.equal(before.overall_score, 0.8);
      assert.equal(candidate.id, proposal.id);
      assert.equal(options?.repoRoot, process.cwd());
      return {
        decision: {
          passed: true,
          reasons: ["ok"],
          before_score: 0.8,
          after_score: 0.8,
        },
        worktreeCleaned: true,
      };
    },
  });
  const record = await runTask([task], task, { proposal: proposalToJson(proposal), root: process.cwd() });
  const result = terminalResult(record) as { passed: boolean; worktreeCleaned: boolean };
  assert.equal(evaluated, true);
  assert.equal(result.passed, true);
  assert.equal(result.worktreeCleaned, true);
});
