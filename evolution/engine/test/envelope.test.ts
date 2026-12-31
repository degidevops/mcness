import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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
import { ensureEngineInitialized } from "../init.ts";
import { createApplyTask } from "../tasks/apply.ts";
import { createPublishTask } from "../tasks/publish.ts";
import { createControlServiceTask } from "../tasks/service-control.ts";
import { defaultCommandRunner, type CommandRunner } from "../../builder/enforce/publish.ts";
import { loadCaps } from "../../builder/enforce/admit.ts";
import { loadRoutingConfig } from "../routing.ts";
import {
  classifyCapsUpdates,
  classifyRoutingChange,
  createEnvelopeApproval,
  updateCapsContent,
} from "../envelope.ts";
import { drainSpool, writeSpoolRequest } from "../spool.ts";
import { startEngineDashboard } from "../dashboard.ts";

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const MCNESS_REPO = "degidevops/mcness";
const DSTACK_REPO = "degidevops/dstack";

const CAPS_YAML = `# Mcness L1 constitutional caps (owner-only)\ncaps:\n  per_cycle:\n    max_tokens: 500000\n    max_wall_time_minutes: 120\n    max_candidate_patches: 500\n    min_gap_minutes: 2\n  daily:\n    max_cycles: 1000\n  weekly:\n    max_tokens: 10000000\n    max_applied_patches: 1000\n`;

const ROUTING_JSON = `${JSON.stringify(
  {
    version: 1,
    virtual: {
      id: "auto",
      primary: "vsllm/deepseek-v4.1-flash-1214",
      fallbacks: ["vsllm/claude-opus-5-6"],
    },
    timeout_seconds: 180,
    max_retries: 2,
    cooldown: { initial_seconds: 30, max_seconds: 1800, backoff_factor: 2 },
    key_pool_providers: ["nvidia", "vsllm"],
  },
  null,
  2,
)}\n`;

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
  const base = mkdtempSync(join(tmpdir(), "mcness-envelope-"));
  const dstackRoot = join(base, "dstack");
  const mcnessRoot = join(dstackRoot, "apps", "mcness");
  const piAgentRoot = join(base, "pi-agent");
  const homeRoot = join(base, "home");
  mkdirSync(piAgentRoot, { recursive: true });
  mkdirSync(homeRoot, { recursive: true });

  initRepo(mcnessRoot, {
    "AGENTS.md": "# Agents\ninitial\n",
    ".gitignore": "evolution/reports/utility-registry.json\n",
    "evolution/constitution/caps.yaml": CAPS_YAML,
    "evolution/routing.json": ROUTING_JSON,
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

function makeFakeRunner(opts: { mcnessBare: string; dstackBare: string }) {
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
        const pr = prs.get(args[2]);
        return { status: 0, stdout: JSON.stringify({ state: pr?.state ?? "UNKNOWN" }), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        const pr = prs.get(args[2]);
        if (!pr) return { status: 1, stdout: "", stderr: `unknown PR ${args[2]}` };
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

function tempPaths(): EnginePaths {
  const home = mkdtempSync(join(tmpdir(), "mcness-envelope-home-"));
  return {
    home,
    dbPath: join(home, "engine.sqlite"),
    controlDir: join(home, "control"),
    ledgerPath: join(home, "signals.jsonl"),
    pidPath: join(home, "daemon.pid"),
    logPath: join(home, "daemon.log"),
  };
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

async function openControlHarness(paths: EnginePaths, root: string, runner: CommandRunner, now: () => number) {
  const engine = await openEngineWriter(paths);
  const applyTask = createApplyTask({ runner, retryDelayMs: 1, db: engine.db });
  const publishTask = createPublishTask({ runner, retryDelayMs: 1, mergeTimeoutMs: 1000, mergePollMs: 1 });
  const controlTask = createControlServiceTask({
    db: engine.db,
    paths,
    tickMs: 5,
    pid: process.pid,
    token: "test-token",
    onStop: () => undefined,
    once: true,
    root,
    applyTask,
    publishTask,
  });
  const tasks: AnyTask[] = [applyTask, publishTask, controlTask];
  const storage = await openDurableStorage(engine.db);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "mcness-envelope-test", tasks }));
  const harness = await Harness.open(storage, { models: createModels(), registry, now }, BACKGROUND_CONTEXT);
  const conversation = await harness.root(BACKGROUND_CONTEXT);
  await ensureEngineInitialized(harness, BACKGROUND_CONTEXT, { root, paths, now });
  return {
    engine,
    harness,
    controlTask,
    conversation,
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT);
      await engine.close();
    },
  };
}

async function runControl(
  opened: Awaited<ReturnType<typeof openControlHarness>>,
  timeoutMs = 15_000,
): Promise<TaskRecord<unknown, unknown, unknown>> {
  const id = await opened.harness.commit(
    (tx) =>
      tx.createTask(opened.controlTask, {}, {
        ownership: { kind: "conversation" },
        conversationId: opened.conversation.id as never,
      }),
    BACKGROUND_CONTEXT,
  );
  opened.harness.resume();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const record = await opened.harness.getTask(id as never, BACKGROUND_CONTEXT);
    if (record && record.state.status === "terminal") return record as TaskRecord<unknown, unknown, unknown>;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const record = await opened.harness.getTask(id as never, BACKGROUND_CONTEXT);
  throw new Error(`control task did not finish: ${JSON.stringify(record?.state)}`);
}

test("envelope classification: cost/rate increases require approval, safe-direction does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcness-envelope-classify-"));
  mkdirSync(join(dir, "evolution", "constitution"), { recursive: true });
  writeFileSync(join(dir, "evolution", "constitution", "caps.yaml"), CAPS_YAML);
  writeFileSync(join(dir, "evolution", "routing.json"), ROUTING_JSON);
  const caps = loadCaps(dir);

  const raise = classifyCapsUpdates(caps, { "per_cycle.max_tokens": 600000 });
  assert.equal(raise.changed, true);
  assert.equal(raise.requiresApproval, true);

  const lower = classifyCapsUpdates(caps, { "per_cycle.max_tokens": 400000 });
  assert.equal(lower.changed, true);
  assert.equal(lower.requiresApproval, false);

  const lowerGap = classifyCapsUpdates(caps, { "per_cycle.min_gap_minutes": 1 });
  assert.equal(lowerGap.requiresApproval, true);

  const raiseGap = classifyCapsUpdates(caps, { "per_cycle.min_gap_minutes": 5 });
  assert.equal(raiseGap.requiresApproval, false);

  const routing = loadRoutingConfig(dir);
  const nextRouting = { ...routing, virtual: { ...routing.virtual, primary: "vsllm/claude-opus-5-6" } };
  const routingChange = classifyRoutingChange(routing, nextRouting);
  assert.equal(routingChange.changed, true);
  assert.equal(routingChange.requiresApproval, true);

  const updated = updateCapsContent(CAPS_YAML, { "per_cycle.max_tokens": 600000 });
  assert.match(updated, /max_tokens: 600000/);
  assert.match(updated, /min_gap_minutes: 2/);
});

test("envelope approval: pending is a no-op until approve, reject leaves files unchanged", async () => {
  const setup = setupDualRepos();
  const paths = tempPaths();
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const now = () => nowMs;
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
      const opened = await openControlHarness(paths, setup.mcnessRoot, fake.runner, now);
      try {
        const capsPath = join(setup.mcnessRoot, "evolution", "constitution", "caps.yaml");
        const before = readFileSync(capsPath, "utf8");
        const created = await createEnvelopeApproval(
          opened.engine.db,
          setup.mcnessRoot,
          { kind: "caps", updates: { "per_cycle.max_tokens": 600000 } },
          nowMs,
        );
        assert.equal(created.status, "pending");
        assert.equal(created.requiresApproval, true);
        assert.ok(created.id);

        await runControl(opened);
        assert.equal(readFileSync(capsPath, "utf8"), before);
        const stillPending = await opened.engine.db.get<{ status: string }>(
          "SELECT status FROM mcness_approvals WHERE id = ?",
          created.id,
        );
        assert.equal(stillPending?.status, "pending");

        writeSpoolRequest(paths.controlDir, "reject", { approvalId: created.id, decision: "no" }, now);
        await runControl(opened);
        assert.equal(readFileSync(capsPath, "utf8"), before);
        const rejected = await opened.engine.db.get<{ status: string; decision: string }>(
          "SELECT status, decision FROM mcness_approvals WHERE id = ?",
          created.id,
        );
        assert.deepEqual([rejected?.status, rejected?.decision], ["rejected", "no"]);

        const routingBefore = readFileSync(join(setup.mcnessRoot, "evolution", "routing.json"), "utf8");
        const routing = loadRoutingConfig(setup.mcnessRoot);
        const routingApproval = await createEnvelopeApproval(
          opened.engine.db,
          setup.mcnessRoot,
          {
            kind: "routing",
            config: { ...routing, virtual: { ...routing.virtual, primary: "vsllm/claude-opus-5-6" } },
          },
          nowMs,
        );
        assert.equal(routingApproval.status, "pending");
        writeSpoolRequest(paths.controlDir, "reject", { approvalId: routingApproval.id, decision: "not now" }, now);
        await runControl(opened);
        assert.equal(readFileSync(join(setup.mcnessRoot, "evolution", "routing.json"), "utf8"), routingBefore);
        assert.equal(fake.counts.mcnessCreate, 0);
      } finally {
        await opened.close();
      }
    },
  );
});

test("envelope approve runs apply and PR flow; safe-direction changes apply autonomously", async () => {
  const setup = setupDualRepos();
  const paths = tempPaths();
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const now = () => nowMs;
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
      const opened = await openControlHarness(paths, setup.mcnessRoot, fake.runner, now);
      try {
        const pending = await createEnvelopeApproval(
          opened.engine.db,
          setup.mcnessRoot,
          { kind: "caps", updates: { "per_cycle.max_tokens": 600000 } },
          nowMs,
        );
        assert.equal(pending.status, "pending");
        writeSpoolRequest(paths.controlDir, "approve", { approvalId: pending.id, decision: "go" }, now);
        await runControl(opened);
        const applied = await opened.engine.db.get<{ status: string }>(
          "SELECT status FROM mcness_approvals WHERE id = ?",
          pending.id,
        );
        assert.equal(applied?.status, "applied");
        assert.equal(fake.counts.mcnessCreate, 1);
        assert.equal(fake.counts.dstackCreate, 1);
        const mergedCaps = execFileSync(
          "git",
          ["--git-dir", setup.mcnessBare, "show", "refs/heads/main:evolution/constitution/caps.yaml"],
          { encoding: "utf-8" },
        );
        assert.match(mergedCaps, /max_tokens: 600000/);
        const dstackGitlink = execFileSync(
          "git",
          ["--git-dir", setup.dstackBare, "ls-tree", "refs/heads/main", "apps/mcness"],
          { encoding: "utf-8" },
        );
        const mcnessHead = execFileSync("git", ["--git-dir", setup.mcnessBare, "rev-parse", "refs/heads/main"], {
          encoding: "utf-8",
        }).trim();
        assert.match(dstackGitlink, new RegExp(mcnessHead));

        const autonomous = await createEnvelopeApproval(
          opened.engine.db,
          setup.mcnessRoot,
          { kind: "caps", updates: { "per_cycle.max_tokens": 550000 } },
          nowMs + 1,
        );
        assert.equal(autonomous.status, "approved");
        assert.equal(autonomous.requiresApproval, false);
        await runControl(opened);
        const autonomousRow = await opened.engine.db.get<{ status: string; decision: string }>(
          "SELECT status, decision FROM mcness_approvals WHERE id = ?",
          autonomous.id,
        );
        assert.deepEqual([autonomousRow?.status, autonomousRow?.decision], ["applied", "autonomous:safe-direction"]);
        const autonomousCaps = execFileSync(
          "git",
          ["--git-dir", setup.mcnessBare, "show", "refs/heads/main:evolution/constitution/caps.yaml"],
          { encoding: "utf-8" },
        );
        assert.match(autonomousCaps, /max_tokens: 550000/);
        assert.equal(fake.counts.mcnessCreate, 2);
      } finally {
        await opened.close();
      }
    },
  );
});

test("CLI approvals are read-only and CLI/dashboard approval spool payloads match", async () => {
  const home = mkdtempSync(join(tmpdir(), "mcness-envelope-cli-"));
  const paths: EnginePaths = {
    home,
    dbPath: join(home, "engine.sqlite"),
    controlDir: join(home, "control"),
    ledgerPath: join(home, "signals.jsonl"),
    pidPath: join(home, "daemon.pid"),
    logPath: join(home, "daemon.log"),
  };
  const writer = await openEngineWriter(paths);
  const nowMs = Date.parse("2027-01-01T00:00:00.000Z");
  const created = await createEnvelopeApproval(
    writer.db,
    process.cwd(),
    { kind: "caps", updates: { "per_cycle.max_tokens": 600000 } },
    nowMs,
  );
  await writer.close();
  const env = {
    ...process.env,
    MCNESS_HOME: home,
    MCNESS_DB_PATH: paths.dbPath,
    MCNESS_CONTROL_DIR: paths.controlDir,
    MCNESS_LEDGER_PATH: paths.ledgerPath,
  };

  const listed = spawnSync(process.execPath, [CLI, "approvals"], { encoding: "utf8", env });
  assert.equal(listed.status, 0, listed.stderr);
  const rows = JSON.parse(listed.stdout) as { id: string; status: string }[];
  assert.ok(rows.some((row) => row.id === created.id && row.status === "pending"));
  assert.equal(existsSync(paths.dbPath), true);

  const cliApprove = spawnSync(process.execPath, [CLI, "approve", created.id, "--decision", "ok"], {
    encoding: "utf8",
    env,
  });
  assert.equal(cliApprove.status, 0, cliApprove.stderr);
  const cliSpool = drainSpool(paths.controlDir);
  assert.equal(cliSpool.requests.length, 1);
  const cliPayload = cliSpool.requests[0].payload;
  assert.deepEqual(cliPayload, { approvalId: created.id, decision: "ok" });

  const server = await startEngineDashboard({ paths, root: process.cwd(), port: 0 });
  try {
    const response = await fetch(`${server.url}/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "approve", approvalId: created.id, decision: "ok" }),
    });
    assert.equal(response.status, 202);
  } finally {
    await server.close();
  }
  const dashSpool = drainSpool(paths.controlDir);
  assert.equal(dashSpool.requests.length, 1);
  assert.deepEqual(dashSpool.requests[0].payload, cliPayload);

  const cliReject = spawnSync(process.execPath, [CLI, "reject", created.id, "--decision", "no"], {
    encoding: "utf8",
    env,
  });
  assert.equal(cliReject.status, 0, cliReject.stderr);
  const rejectSpool = drainSpool(paths.controlDir);
  assert.deepEqual(rejectSpool.requests[0].payload, { approvalId: created.id, decision: "no" });
});
