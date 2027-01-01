import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { JsonObject, JsonValue } from "@earendil-works/chord/json";
import {
  Harness,
  createRegistry,
  defineExtension,
  defineTask,
  type AnyTask,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { openDurableStorage, openEngineWriter, type EnginePaths } from "../storage.ts";
import { ensureEngineInitialized } from "../init.ts";
import { PublishStateDoc, readPublishState } from "../docs.ts";
import { createApplyTask } from "../tasks/apply.ts";
import { createPublishTask } from "../tasks/publish.ts";
import { createDeployTask } from "../tasks/deploy.ts";
import { createPruneTask } from "../tasks/prune.ts";
import { createRollbackTask } from "../tasks/rollback.ts";
import { createCycleTask } from "../tasks/cycle.ts";
import { defaultCommandRunner, type CommandResult, type CommandRunner } from "../../builder/enforce/publish.ts";
import { applyPatchCommit } from "../../builder/enforce/apply.ts";
import type { CandidateProposal } from "../../builder/strategy/propose.ts";

const MCNESS_REPO = "degidevops/mcness";
const DSTACK_REPO = "degidevops/dstack";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(root: string, files: Record<string, string>): void {
  mkdirSync(root, { recursive: true });
  git(["init", "-q", "-b", "main"], root);
  git(["config", "user.email", "test@example.com"], root);
  git(["config", "user.name", "Test User"], root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

function setupDualRepos() {
  const base = mkdtempSync(join(tmpdir(), "mcness-engine-enforce-"));
  const dstackRoot = join(base, "dstack");
  const mcnessRoot = join(dstackRoot, "apps", "mcness");
  const piAgentRoot = join(base, "pi-agent");
  const homeRoot = join(base, "home");
  mkdirSync(piAgentRoot, { recursive: true });
  mkdirSync(homeRoot, { recursive: true });

  initRepo(mcnessRoot, {
    "AGENTS.md": "# Agents\ninitial\n",
    ".gitignore": "evolution/reports/utility-registry.json\n",
  });
  git(["add", "-A"], mcnessRoot);
  git(["commit", "-q", "-m", "initial mcness"], mcnessRoot);
  const mcnessBare = join(base, "mcness-origin.git");
  git(["init", "--bare", "-q", mcnessBare], base);
  git(["remote", "add", "origin", mcnessBare], mcnessRoot);
  git(["push", "-q", "-u", "origin", "main"], mcnessRoot);

  initRepo(dstackRoot, {
    "skills/.gitkeep": "",
    "scripts/sync.sh": "#!/bin/sh\nexit 0\n",
  });
  chmodSync(join(dstackRoot, "scripts", "sync.sh"), 0o755);
  git(["add", "-A"], dstackRoot);
  git(["commit", "-q", "-m", "initial dstack"], dstackRoot);
  const dstackBare = join(base, "dstack-origin.git");
  git(["init", "--bare", "-q", dstackBare], base);
  git(["remote", "add", "origin", dstackBare], dstackRoot);
  git(["push", "-q", "-u", "origin", "main"], dstackRoot);

  return { base, dstackRoot, mcnessRoot, piAgentRoot, homeRoot, mcnessBare, dstackBare };
}

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function makeFakeRunner(opts: {
  mcnessBare: string;
  dstackBare: string;
  failMcnessMergeOnce?: () => boolean;
}) {
  const prs = new Map<string, { repo: string; head: string; state: string }>();
  const counts = { mcnessCreate: 0, dstackCreate: 0 };
  let prCounter = 0;
  const runner: CommandRunner = (command, args, options) => {
    if (command === "gh") {
      if (args[0] === "pr" && args[1] === "create") {
        const repo = argValue(args, "--repo") ?? "";
        const head = argValue(args, "--head") ?? "";
        if (repo === MCNESS_REPO) counts.mcnessCreate++;
        if (repo === DSTACK_REPO) counts.dstackCreate++;
        prCounter++;
        const url = `https://github.com/${repo}/pull/${prCounter}`;
        prs.set(url, { repo, head, state: "OPEN" });
        return { status: 0, stdout: `${url}\n`, stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "list") {
        const repo = argValue(args, "--repo") ?? "";
        const head = argValue(args, "--head") ?? "";
        const matches = [...prs.entries()]
          .filter(([, pr]) => pr.repo === repo && pr.head === head)
          .map(([url, pr]) => ({ url, state: pr.state }));
        return { status: 0, stdout: JSON.stringify(matches), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        const url = args[2];
        const pr = prs.get(url);
        return { status: 0, stdout: JSON.stringify({ state: pr?.state ?? "UNKNOWN" }), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        const url = args[2];
        const pr = prs.get(url);
        if (!pr) return { status: 1, stdout: "", stderr: `unknown PR ${url}` };
        if (pr.repo === MCNESS_REPO && opts.failMcnessMergeOnce?.()) {
          return { status: 1, stdout: "", stderr: "simulated merge failure" };
        }
        const bare = pr.repo === MCNESS_REPO ? opts.mcnessBare : opts.dstackBare;
        const branchSha = execFileSync("git", ["--git-dir", bare, "rev-parse", `refs/heads/${pr.head}`], {
          encoding: "utf-8",
        }).trim();
        execFileSync("git", ["--git-dir", bare, "update-ref", "refs/heads/main", branchSha]);
        execFileSync("git", ["--git-dir", bare, "update-ref", "-d", `refs/heads/${pr.head}`]);
        pr.state = "MERGED";
        return { status: 0, stdout: "", stderr: "" };
      }
    }
    return defaultCommandRunner(command, args, options);
  };
  return { runner, counts };
}

function makeCandidate(id: string): CandidateProposal {
  return {
    id,
    target_layer: "L3",
    trigger_signature: "sig-v36",
    title: "Add durable enforce skill",
    description: "Adds a concrete skill for durable enforcement verification",
    changes: [
      {
        path: "evolution/artifacts/skills/v36-skill/SKILL.md",
        action: "create",
        content:
          "---\nname: v36-skill\ndescription: Tested durable enforce skill\n---\n# Durable Enforce\n\nWhen the `bash` tool exits non-zero, inspect the failing command and input file at `/tmp/v36.json`. Reproduce the error, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the fix.\n",
      },
    ],
    explanation: "durable enforce workflow test",
  };
}

function tempPaths(): EnginePaths {
  const home = mkdtempSync(join(tmpdir(), "mcness-engine-enforce-home-"));
  return {
    home,
    dbPath: join(home, "engine.sqlite"),
    controlDir: join(home, "control"),
    ledgerPath: join(home, "signals.jsonl"),
    pidPath: join(home, "daemon.pid"),
    logPath: join(home, "daemon.log"),
  };
}

async function openHarness(
  paths: EnginePaths,
  runner: CommandRunner,
  now: () => number,
  tasksOverride?: AnyTask[],
) {
  const engine = await openEngineWriter(paths);
  const db = engine.db;
  const tasks: AnyTask[] = tasksOverride ?? [
    createApplyTask({ runner, retryDelayMs: 1 }),
    createPublishTask({ runner, retryDelayMs: 1, mergeTimeoutMs: 1000, mergePollMs: 1 }),
    createDeployTask(),
    createPruneTask(),
    createRollbackTask(),
  ];
  const storage = await openDurableStorage(db);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "mcness-engine-enforce-test", tasks }));
  const harness = await Harness.open(storage, { models: createModels(), registry, now }, BACKGROUND_CONTEXT);
  const root = await harness.root(BACKGROUND_CONTEXT);
  return {
    harness,
    root,
    tasks,
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT);
      await engine.close();
    },
  };
}

function constantJsonTask(name: string, result: JsonValue) {
  return defineTask<JsonObject, { phase: "run" }, JsonValue, Record<string, never>>({
    name,
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (_task, runtime, context) => {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result } }),
          context,
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "aborted" } }),
        context,
      );
    },
  });
}

async function runTask(
  opened: Awaited<ReturnType<typeof openHarness>>,
  name: string,
  input: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<TaskRecord<unknown, unknown, unknown>> {
  const task = opened.tasks.find(
    (candidate) => (candidate as unknown as { definition: { name: string } }).definition.name === name,
  );
  if (!task) throw new Error(`task ${name} not registered`);
  const id = await opened.harness.commit(
    (tx) =>
      tx.createTask(task, input, {
        ownership: { kind: "conversation" },
        conversationId: opened.root.id as never,
      }),
    BACKGROUND_CONTEXT,
  );
  opened.harness.resume();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const record = await opened.harness.getTask(id as never, BACKGROUND_CONTEXT);
    if (record && record.state.status === "terminal") {
      return record as TaskRecord<unknown, unknown, unknown>;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const record = await opened.harness.getTask(id as never, BACKGROUND_CONTEXT);
  throw new Error(`task ${name} did not finish: ${JSON.stringify(record?.state)}`);
}

function resultOf(record: TaskRecord<unknown, unknown, unknown>): Record<string, unknown> {
  if (record.state.status !== "terminal" || record.state.outcome.status !== "completed") {
    throw new Error(`task not completed: ${JSON.stringify(record.state)}`);
  }
  return record.state.outcome.result as Record<string, unknown>;
}

function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(values)) {
    prev[key] = process.env[key];
    process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("engine enforce tasks: apply, crash, publish once, deploy only after both merges", async () => {
  const setup = setupDualRepos();
  const paths = tempPaths();
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const now = () => nowMs;
  const candidate = makeCandidate("cand-v36-ok");
  const gateDecision = { passed: true, reasons: [], before_score: 1, after_score: 1 };
  const fake = makeFakeRunner({ mcnessBare: setup.mcnessBare, dstackBare: setup.dstackBare });

  await withEnv(
    {
      MCNESS_HOME: setup.homeRoot,
      MCNESS_DSTACK_ROOT: setup.dstackRoot,
      MCNESS_PI_AGENT_ROOT: setup.piAgentRoot,
      MCNESS_GH_MCNESS_REPO: MCNESS_REPO,
      MCNESS_GH_DSTACK_REPO: DSTACK_REPO,
    },
    async () => {
      const first = await openHarness(paths, fake.runner, now);
      await ensureEngineInitialized(first.harness, BACKGROUND_CONTEXT, { root: setup.mcnessRoot, paths, now });
      const applyRecord = await runTask(first, "mcness.apply", {
        proposal: candidate,
        gateDecision,
        root: setup.mcnessRoot,
      });
      const applyResult = resultOf(applyRecord);
      assert.equal(applyResult.applied, true, JSON.stringify(applyResult));
      assert.equal(applyResult.patch_id, candidate.id);
      await first.close();

      const reopened = await openHarness(paths, fake.runner, now);
      try {
        await ensureEngineInitialized(reopened.harness, BACKGROUND_CONTEXT, {
          root: setup.mcnessRoot,
          paths,
          now,
        });
        const earlyDeploy = resultOf(
          await runTask(reopened, "mcness.deploy", {
            proposal: candidate,
            root: setup.mcnessRoot,
            piAgentRoot: setup.piAgentRoot,
          }),
        );
        assert.equal(earlyDeploy.deployed, false);
        assert.equal(existsSync(join(setup.piAgentRoot, "skills", "v36-skill", "SKILL.md")), false);

        const publishRecord = await runTask(reopened, "mcness.publish", {
          proposal: candidate,
          gateDecision,
          root: setup.mcnessRoot,
        });
        const publishResult = resultOf(publishRecord);
        assert.equal(publishResult.success, true, JSON.stringify(publishResult));
        assert.equal(publishResult.fatal, false);
        assert.ok(String(publishResult.mcness_pr).includes("/pull/"));
        assert.ok(String(publishResult.dstack_pr).includes("/pull/"));
        assert.equal(fake.counts.mcnessCreate, 1);
        assert.equal(fake.counts.dstackCreate, 1);

        const dstackSkill = execFileSync(
          "git",
          ["--git-dir", setup.dstackBare, "show", "refs/heads/main:skills/v36-skill/SKILL.md"],
          { encoding: "utf-8" },
        );
        assert.match(dstackSkill, /name: v36-skill/);
        assert.equal(existsSync(join(setup.piAgentRoot, "skills", "v36-skill", "SKILL.md")), false);

        const deployRecord = await runTask(reopened, "mcness.deploy", {
          proposal: candidate,
          root: setup.mcnessRoot,
          piAgentRoot: setup.piAgentRoot,
        });
        const deployResult = resultOf(deployRecord);
        assert.equal(deployResult.deployed, true, JSON.stringify(deployResult));
        assert.equal(deployResult.deployed_artifacts, 1);
        assert.equal(existsSync(join(setup.piAgentRoot, "skills", "v36-skill", "SKILL.md")), true);

        const state = readPublishState(await reopened.harness.snapshot(PublishStateDoc, BACKGROUND_CONTEXT));
        assert.equal(state[candidate.id]?.stage, "deployed");
        assert.equal(state[candidate.id]?.deployed, true);

        const pruneResult = resultOf(
          await runTask(reopened, "mcness.prune", { root: setup.mcnessRoot, piAgentRoot: setup.piAgentRoot }),
        );
        assert.equal(pruneResult.pruned_count, 0);
      } finally {
        await reopened.close();
      }
    },
  );
});

test("engine publish task: resumes after merge failure without opening a second PR", async () => {
  const setup = setupDualRepos();
  const paths = tempPaths();
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const now = () => nowMs;
  const candidate = makeCandidate("cand-v36-resume");
  const gateDecision = { passed: true, reasons: [], before_score: 1, after_score: 1 };
  let failMerge = true;
  const fake = makeFakeRunner({
    mcnessBare: setup.mcnessBare,
    dstackBare: setup.dstackBare,
    failMcnessMergeOnce: () => {
      if (!failMerge) return false;
      failMerge = false;
      return true;
    },
  });

  await withEnv(
    {
      MCNESS_HOME: setup.homeRoot,
      MCNESS_DSTACK_ROOT: setup.dstackRoot,
      MCNESS_PI_AGENT_ROOT: setup.piAgentRoot,
      MCNESS_GH_MCNESS_REPO: MCNESS_REPO,
      MCNESS_GH_DSTACK_REPO: DSTACK_REPO,
    },
    async () => {
      const opened = await openHarness(paths, fake.runner, now);
      try {
        await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, {
          root: setup.mcnessRoot,
          paths,
          now,
        });
        const applyResult = resultOf(
          await runTask(opened, "mcness.apply", {
            proposal: candidate,
            gateDecision,
            root: setup.mcnessRoot,
          }),
        );
        assert.equal(applyResult.applied, true, JSON.stringify(applyResult));

        const failedPublish = resultOf(
          await runTask(opened, "mcness.publish", {
            proposal: candidate,
            gateDecision,
            root: setup.mcnessRoot,
          }),
        );
        assert.equal(failedPublish.success, false);
        assert.equal(failedPublish.fatal, true);
        assert.equal(fake.counts.mcnessCreate, 1);
        const afterFailure = readPublishState(await opened.harness.snapshot(PublishStateDoc, BACKGROUND_CONTEXT));
        assert.ok(afterFailure[candidate.id]?.mcness_pr);
        assert.equal(afterFailure[candidate.id]?.dstack_pr, undefined);

        const resumedPublish = resultOf(
          await runTask(opened, "mcness.publish", {
            proposal: candidate,
            gateDecision,
            root: setup.mcnessRoot,
          }),
        );
        assert.equal(resumedPublish.success, true, JSON.stringify(resumedPublish));
        assert.equal(fake.counts.mcnessCreate, 1, "resume must reuse the existing mcness PR");
        assert.equal(fake.counts.dstackCreate, 1);

        const deployResult = resultOf(
          await runTask(opened, "mcness.deploy", {
            proposal: candidate,
            root: setup.mcnessRoot,
            piAgentRoot: setup.piAgentRoot,
          }),
        );
        assert.equal(deployResult.deployed, true, JSON.stringify(deployResult));
        assert.equal(existsSync(join(setup.piAgentRoot, "skills", "v36-skill", "SKILL.md")), true);
      } finally {
        await opened.close();
      }
    },
  );
});

test("engine cycle task: durable chain applies, publishes once, deploys after both merges", async () => {
  const setup = setupDualRepos();
  const paths = tempPaths();
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const now = () => nowMs;
  const candidate = makeCandidate("cand-cycle-full");
  const cluster = {
    signature: "sig-cycle-full",
    type: "tool_error",
    count: 3,
    first_seen: "2026-12-30T00:00:00.000Z",
    last_seen: "2026-12-30T01:00:00.000Z",
    sample_details: [{ detail: "bash exit code 1 /tmp/v36.json Durable Enforce" }],
    qualifies_for_patch: true,
  };
  const fake = makeFakeRunner({ mcnessBare: setup.mcnessBare, dstackBare: setup.dstackBare });
  const proposeTask = constantJsonTask("test.cycle.propose", {
    proposal: candidate,
    tokensUsed: 12,
    modelCalls: 1,
  });
  const admitTask = constantJsonTask("test.cycle.admit", { admitted: true, reasons: [] });
  const gateTask = constantJsonTask("test.cycle.gate", {
    passed: true,
    reasons: [],
    before_score: 1,
    after_score: 1,
    worktreeCleaned: true,
  });
  const smokeTask = constantJsonTask("test.cycle.smoke", { passed: true, reasons: [] });
  const applyTask = createApplyTask({ runner: fake.runner, retryDelayMs: 1 });
  const publishTask = createPublishTask({
    runner: fake.runner,
    retryDelayMs: 1,
    mergeTimeoutMs: 1000,
    mergePollMs: 1,
  });
  const deployTask = createDeployTask();
  const pruneTask = createPruneTask();
  const cycleTask = createCycleTask({
    root: setup.mcnessRoot,
    piAgentRoot: setup.piAgentRoot,
    proposeTask,
    admitTask,
    gateTask,
    smokeTask,
    applyTask,
    publishTask,
    deployTask,
    pruneTask,
  });

  await withEnv(
    {
      MCNESS_HOME: setup.homeRoot,
      MCNESS_DSTACK_ROOT: setup.dstackRoot,
      MCNESS_PI_AGENT_ROOT: setup.piAgentRoot,
      MCNESS_GH_MCNESS_REPO: MCNESS_REPO,
      MCNESS_GH_DSTACK_REPO: DSTACK_REPO,
    },
    async () => {
      const opened = await openHarness(paths, fake.runner, now, [
        proposeTask,
        admitTask,
        gateTask,
        smokeTask,
        applyTask,
        publishTask,
        deployTask,
        pruneTask,
        cycleTask,
      ]);
      try {
        await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, {
          root: setup.mcnessRoot,
          paths,
          now,
        });
        const record = await runTask(
          opened,
          "mcness.cycle",
          { clusters: [cluster], startedAtMs: nowMs },
          30_000,
        );
        const result = resultOf(record);
        assert.equal(result.applied, 1, JSON.stringify(result));
        assert.equal(result.rejected, 0, JSON.stringify(result));
        assert.deepEqual(result.applied_patch_ids, [candidate.id]);
        assert.equal(fake.counts.mcnessCreate, 1);
        assert.equal(fake.counts.dstackCreate, 1);
        const state = readPublishState(await opened.harness.snapshot(PublishStateDoc, BACKGROUND_CONTEXT));
        assert.equal(state[candidate.id]?.stage, "deployed");
        assert.equal(existsSync(join(setup.piAgentRoot, "skills", "v36-skill", "SKILL.md")), true);
        const dstackSkill = execFileSync(
          "git",
          ["--git-dir", setup.dstackBare, "show", "refs/heads/main:skills/v36-skill/SKILL.md"],
          { encoding: "utf-8" },
        );
        assert.match(dstackSkill, /name: v36-skill/);
      } finally {
        await opened.close();
      }
    },
  );
});

test("engine rollback task: reverts patch found by metadata after SHA rewrite", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcness-engine-rollback-"));
  git(["init", "-q", "-b", "main"], root);
  git(["config", "user.email", "test@example.com"], root);
  git(["config", "user.name", "Test User"], root);
  writeFileSync(join(root, "AGENTS.md"), "# Agents\noriginal\n");
  git(["add", "AGENTS.md"], root);
  git(["commit", "-q", "-m", "initial"], root);

  const candidate = makeCandidate("cand-v36-rollback");
  const applied = applyPatchCommit(
    candidate,
    { passed: true, reasons: [], before_score: 1, after_score: 1 },
    root,
  );
  assert.equal(applied.success, true, applied.error);
  execFileSync("git", ["commit", "--amend", "--no-edit", "-q"], {
    cwd: root,
    env: { ...process.env, GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" },
  });
  assert.notEqual(git(["rev-parse", "HEAD"], root), applied.commitHash);

  const paths = tempPaths();
  const fake = makeFakeRunner({ mcnessBare: join(root, ".git"), dstackBare: join(root, ".git") });
  const opened = await openHarness(paths, fake.runner, () => Date.parse("2027-01-01T00:00:00.000Z"));
  try {
    await ensureEngineInitialized(opened.harness, BACKGROUND_CONTEXT, { root, paths });
    const rollbackResult = resultOf(
      await runTask(opened, "mcness.rollback", { reason: "rebase rewrote patch SHA", root }),
    );
    assert.equal(rollbackResult.rolled_back, true, JSON.stringify(rollbackResult));
    assert.equal(rollbackResult.reverted_patch_id, candidate.id);
    assert.equal(readFileSync(join(root, "AGENTS.md"), "utf-8"), "# Agents\noriginal\n");
  } finally {
    await opened.close();
  }
});
