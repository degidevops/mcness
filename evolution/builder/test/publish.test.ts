import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import type { CandidateProposal } from "../strategy/propose.ts";
import { publishCandidatePatch, defaultCommandRunner, type CommandResult, type CommandRunner } from "../enforce/publish.ts";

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

function setupDualRepos(): {
  base: string;
  dstackRoot: string;
  mcnessRoot: string;
  piAgentRoot: string;
  homeRoot: string;
  mcnessBare: string;
  dstackBare: string;
  mcnessInitial: string;
  dstackInitial: string;
} {
  const base = mkdtempSync(join(tmpdir(), "mcness-publish-"));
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
  const mcnessInitial = git(["rev-parse", "HEAD"], mcnessRoot);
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
  const dstackInitial = git(["rev-parse", "HEAD"], dstackRoot);
  const dstackBare = join(base, "dstack-origin.git");
  git(["init", "--bare", "-q", dstackBare], base);
  git(["remote", "add", "origin", dstackBare], dstackRoot);
  git(["push", "-q", "-u", "origin", "main"], dstackRoot);

  return {
    base,
    dstackRoot,
    mcnessRoot,
    piAgentRoot,
    homeRoot,
    mcnessBare,
    dstackBare,
    mcnessInitial,
    dstackInitial,
  };
}

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function makeFakeRunner(opts: {
  mcnessBare: string;
  dstackBare: string;
  failPushOnce?: boolean;
  failDstackCreate?: boolean;
}): CommandRunner {
  const prs = new Map<string, { repo: string; head: string }>();
  let prCounter = 0;
  let failedPush = false;
  return (command: string, args: string[], options?: { cwd?: string; env?: Record<string, string | undefined> }): CommandResult => {
    if (command === "git" && args[0] === "push" && opts.failPushOnce && !failedPush) {
      failedPush = true;
      return { status: 1, stdout: "", stderr: "fatal: unable to access remote: network timeout" };
    }
    if (command === "gh") {
      if (args[0] === "pr" && args[1] === "create") {
        const repo = argValue(args, "--repo") ?? "";
        const head = argValue(args, "--head") ?? "";
        if (opts.failDstackCreate && repo === DSTACK_REPO) {
          return { status: 1, stdout: "", stderr: "validation failed: simulated dstack PR error" };
        }
        prCounter++;
        const url = `https://github.com/${repo}/pull/${prCounter}`;
        prs.set(url, { repo, head });
        return { status: 0, stdout: `${url}\n`, stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        const url = args[2];
        const pr = prs.get(url);
        if (!pr) return { status: 1, stdout: "", stderr: `unknown PR ${url}` };
        const bare = pr.repo === MCNESS_REPO ? opts.mcnessBare : opts.dstackBare;
        const branchSha = execFileSync("git", ["--git-dir", bare, "rev-parse", `refs/heads/${pr.head}`], {
          encoding: "utf-8",
        }).trim();
        execFileSync("git", ["--git-dir", bare, "update-ref", "refs/heads/main", branchSha]);
        execFileSync("git", ["--git-dir", bare, "update-ref", "-d", `refs/heads/${pr.head}`]);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return { status: 0, stdout: JSON.stringify({ state: "MERGED" }), stderr: "" };
      }
    }
    return defaultCommandRunner(command, args, options);
  };
}

function makeCandidate(id: string): CandidateProposal {
  return {
    id,
    target_layer: "L3",
    trigger_signature: "sig-publish",
    title: "Add publish recovery skill",
    description: "Adds a concrete skill for publish workflow verification",
    changes: [
      {
        path: "evolution/artifacts/skills/publish-skill/SKILL.md",
        action: "create",
        content:
          "---\nname: publish-skill\ndescription: Tested publish skill\n---\n# Publish\n\nWhen the `bash` tool exits non-zero, inspect the failing command and input file at `/tmp/publish.json`. Reproduce the error, capture the exit code, and apply the minimal Layer 3 artifact change before rerunning the benchmark task to confirm the fix.\n",
      },
    ],
    explanation: "publish workflow test",
  };
}

function withEnv<T>(values: Record<string, string>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(values)) {
    prev[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("publishCandidatePatch: creates/merges mcness + dstack PRs, retries push once, then deploys runtime", () => {
  const setup = setupDualRepos();
  try {
    const candidate = makeCandidate("cand-publish-ok");
    const runner = makeFakeRunner({
      mcnessBare: setup.mcnessBare,
      dstackBare: setup.dstackBare,
      failPushOnce: true,
    });
    const result = withEnv({ MCNESS_HOME: setup.homeRoot }, () =>
      publishCandidatePatch(
        candidate,
        { passed: true, reasons: [], before_score: 1, after_score: 1 },
        {
          root: setup.mcnessRoot,
          dstackRoot: setup.dstackRoot,
          piAgentRoot: setup.piAgentRoot,
          mcnessRepo: MCNESS_REPO,
          dstackRepo: DSTACK_REPO,
          runner,
          retryDelayMs: 1,
          mergePollMs: 1,
          mergeTimeoutMs: 1000,
        }
      )
    );

    assert.equal(result.success, true, result.reasons.join("; "));
    assert.equal(result.fatal, false);
    assert.ok(result.mcness_pr?.includes("/pull/"));
    assert.ok(result.dstack_pr?.includes("/pull/"));
    assert.equal(result.deployed_artifacts, 1);
    assert.ok(result.merged_commit_hash && /^[0-9a-f]{40}$/.test(result.merged_commit_hash));

    const mcnessLog = git(["log", "--format=%s", "origin/main"], setup.mcnessRoot);
    assert.match(mcnessLog, /apply patch cand-publish-ok/);
    assert.match(mcnessLog, /record applied patch cand-publish-ok/);
    assert.equal(git(["status", "--porcelain"], setup.mcnessRoot), "");
    assert.equal(git(["status", "--porcelain"], setup.dstackRoot), "");

    const dstackSkill = execFileSync(
      "git",
      ["--git-dir", setup.dstackBare, "show", "refs/heads/main:skills/publish-skill/SKILL.md"],
      { encoding: "utf-8" }
    );
    assert.match(dstackSkill, /name: publish-skill/);

    const lsTree = git(["ls-tree", "HEAD", "apps/mcness"], setup.dstackRoot);
    assert.match(lsTree, /^160000 commit [0-9a-f]{40}\tapps\/mcness$/);
    assert.ok(lsTree.includes(git(["rev-parse", "HEAD"], setup.mcnessRoot)));
    assert.ok(existsSync(join(setup.piAgentRoot, "skills", "publish-skill", "SKILL.md")));
    assert.equal(
      readFileSync(join(setup.piAgentRoot, "skills", "publish-skill", "SKILL.md"), "utf-8").includes("name: publish-skill"),
      true
    );
  } finally {
    rmSync(setup.base, { recursive: true, force: true });
  }
});

test("publishCandidatePatch: fail-closed when dstack PR fails after mcness merge; runtime not deployed", () => {
  const setup = setupDualRepos();
  try {
    const candidate = makeCandidate("cand-publish-fail");
    const runner = makeFakeRunner({
      mcnessBare: setup.mcnessBare,
      dstackBare: setup.dstackBare,
      failDstackCreate: true,
    });
    const result = withEnv({ MCNESS_HOME: setup.homeRoot }, () =>
      publishCandidatePatch(
        candidate,
        { passed: true, reasons: [], before_score: 1, after_score: 1 },
        {
          root: setup.mcnessRoot,
          dstackRoot: setup.dstackRoot,
          piAgentRoot: setup.piAgentRoot,
          mcnessRepo: MCNESS_REPO,
          dstackRepo: DSTACK_REPO,
          runner,
          retryDelayMs: 1,
          mergePollMs: 1,
          mergeTimeoutMs: 1000,
        }
      )
    );

    assert.equal(result.success, false);
    assert.equal(result.fatal, true);
    assert.match(result.reasons.join("; "), /gh pr create failed/);
    assert.ok(result.mcness_pr);
    assert.equal(result.dstack_pr, undefined);
    assert.notEqual(git(["rev-parse", "origin/main"], setup.mcnessRoot), setup.mcnessInitial);
    assert.equal(git(["rev-parse", "origin/main"], setup.dstackRoot), setup.dstackInitial);
    assert.equal(existsSync(join(setup.piAgentRoot, "skills", "publish-skill", "SKILL.md")), false);
    assert.equal(git(["status", "--porcelain"], setup.mcnessRoot), "");
  } finally {
    rmSync(setup.base, { recursive: true, force: true });
  }
});
