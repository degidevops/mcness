import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CandidateProposal } from "../strategy/propose.ts";
import type { GateDecision } from "./gate.ts";
import { applyPatchCommit } from "./apply.ts";
import { deployCandidate, getPiAgentRoot, mirrorCandidateToDstack, resolveDstackRoot } from "./deploy.ts";

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { cwd?: string; env?: Record<string, string | undefined> }
) => CommandResult;

export interface PublishOptions {
  root?: string;
  dstackRoot?: string;
  piAgentRoot?: string;
  runner?: CommandRunner;
  mcnessRepo?: string;
  dstackRepo?: string;
  baseBranch?: string;
  mergeTimeoutMs?: number;
  mergePollMs?: number;
  retryDelayMs?: number;
}

export interface PublishResult {
  success: boolean;
  fatal: boolean;
  patch_id: string;
  mcness_branch?: string;
  mcness_pr?: string;
  dstack_pr?: string;
  merged_commit_hash?: string;
  deployed_artifacts?: number;
  reasons: string[];
}

export function defaultCommandRunner(
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {}
): CommandResult {
  try {
    const stdout = execFileSync(command, args, {
      cwd: options.cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_EDITOR: "true",
        GH_PROMPT_DISABLED: "1",
        ...(options.env ?? {}),
      },
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout: String(stdout ?? ""), stderr: "" };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    return {
      status: typeof e.status === "number" ? e.status : 1,
      stdout: e.stdout !== undefined ? String(e.stdout) : "",
      stderr: e.stderr !== undefined ? String(e.stderr) : String(e.message ?? err),
    };
  }
}

export function errorText(res: CommandResult): string {
  return [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join(" | ") || `exit ${res.status}`;
}

export function isNetworkError(res: CommandResult): boolean {
  const text = `${res.stderr} ${res.stdout}`.toLowerCase();
  return /network|timeout|timed out|connection|could not resolve|tls|502|503|504|econn|etimedout|unable to access/.test(text);
}

function sleepMs(ms: number): void {
  if (ms <= 0) return;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Small synchronous wait keeps publish ordering deterministic inside a cycle.
  }
}

function parseGithubRepo(remoteUrl: string): string | null {
  const match = remoteUrl.trim().match(/github\.com[:/]([^/]+\/[^/\s]+?)(?:\.git)?$/i);
  return match ? match[1] : null;
}

export function resolveRepoSlug(root: string, runner: CommandRunner, explicit: string | undefined, envName: string): string | null {
  if (explicit) return explicit;
  if (process.env[envName]) return process.env[envName]!;
  const res = runner("git", ["remote", "get-url", "origin"], { cwd: root });
  if (res.status !== 0) return null;
  return parseGithubRepo(res.stdout);
}

export function parseStatusPaths(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => {
      const raw = line.slice(3).trim();
      const withoutRename = raw.includes(" -> ") ? raw.split(" -> ").pop()! : raw;
      return withoutRename.replace(/^"|"$/g, "");
    });
}

const ALLOWED_MCNESS_DIRTY = new Set([
  "evolution/reports/audit.jsonl",
  "evolution/reports/last-known-good.json",
]);

export function retryOnce(
  runner: CommandRunner,
  command: string,
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined> },
  retryDelayMs: number,
  retryPredicate: (res: CommandResult) => boolean
): CommandResult {
  let res = runner(command, args, options);
  if (res.status !== 0 && retryPredicate(res)) {
    sleepMs(retryDelayMs);
    res = runner(command, args, options);
  }
  return res;
}

export function preflightRepo(
  root: string,
  label: string,
  baseBranch: string,
  runner: CommandRunner,
  retryDelayMs: number,
  allowReportDirty: boolean,
  extraAllowedDirty: ReadonlySet<string> = new Set()
): string | null {
  if (!existsSync(root)) return `${label} repository root does not exist: ${root}`;

  const branchRes = runner("git", ["branch", "--show-current"], { cwd: root });
  if (branchRes.status !== 0) return `${label} git branch check failed: ${errorText(branchRes)}`;
  const branch = branchRes.stdout.trim();
  if (branch !== baseBranch) {
    return `${label} must be on ${baseBranch} before publishing (currently ${branch || "detached"})`;
  }

  const statusRes = runner("git", ["status", "--porcelain"], { cwd: root });
  if (statusRes.status !== 0) return `${label} git status failed: ${errorText(statusRes)}`;
  const dirtyPaths = parseStatusPaths(statusRes.stdout);
  const disallowed = dirtyPaths.filter((p) => {
    if (allowReportDirty && ALLOWED_MCNESS_DIRTY.has(p)) return false;
    if (extraAllowedDirty.has(p)) return false;
    return true;
  });
  if (disallowed.length > 0) {
    return `${label} working tree is not clean: ${disallowed.slice(0, 5).join(", ")}`;
  }

  const fetchRes = retryOnce(
    runner,
    "git",
    ["fetch", "origin", baseBranch],
    { cwd: root },
    retryDelayMs,
    () => true
  );
  if (fetchRes.status !== 0) {
    return `${label} fetch origin ${baseBranch} failed: ${errorText(fetchRes)}`;
  }

  const syncRes = runner("git", ["rev-list", "--left-right", "--count", `HEAD...origin/${baseBranch}`], {
    cwd: root,
  });
  if (syncRes.status !== 0) return `${label} sync check failed: ${errorText(syncRes)}`;
  const [ahead, behind] = syncRes.stdout.trim().split(/\s+/).map((n) => Number(n));
  if (ahead !== 0 || behind !== 0) {
    return `${label} ${baseBranch} is not synced with origin/${baseBranch} (ahead=${ahead ?? 0}, behind=${behind ?? 0})`;
  }
  return null;
}

export function safeBranchName(candidateId: string): string {
  const cleaned = candidateId.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/-+/g, "-");
  return `evolve/${cleaned || "patch"}`;
}

export function buildPrBody(candidate: CandidateProposal, gateDecision: GateDecision, mergedCommit?: string): string {
  const lines = [
    "## Evolution Patch",
    "",
    `- Patch ID: ${candidate.id}`,
    `- Trigger Signature: ${candidate.trigger_signature}`,
    `- Layer: ${candidate.target_layer}`,
    `- Score: ${gateDecision.before_score} -> ${gateDecision.after_score}`,
    `- Title: ${candidate.title}`,
    "",
    candidate.description,
    "",
    "### Changes",
    ...candidate.changes.map((change) => `- ${change.action}: ${change.path}`),
  ];
  if (mergedCommit) lines.push("", `Merged mcness commit: ${mergedCommit}`);
  lines.push("", "Generated by mcness out-of-band builder.");
  return lines.join("\n");
}

export function createPullRequest(
  runner: CommandRunner,
  repo: string,
  baseBranch: string,
  branch: string,
  title: string,
  body: string,
  cwd: string,
  retryDelayMs: number
): { url?: string; error?: string } {
  const res = retryOnce(
    runner,
    "gh",
    ["pr", "create", "--repo", repo, "--base", baseBranch, "--head", branch, "--title", title, "--body", body],
    { cwd },
    retryDelayMs,
    (r) => isNetworkError(r)
  );
  if (res.status !== 0) return { error: `gh pr create failed: ${errorText(res)}` };
  const match = res.stdout.match(/https:\/\/\S+\/pull\/\d+/);
  if (!match) return { error: `gh pr create did not return a PR URL: ${res.stdout.trim()}` };
  return { url: match[0] };
}

export function waitForMerge(
  runner: CommandRunner,
  repo: string,
  prUrl: string,
  cwd: string,
  timeoutMs: number,
  pollMs: number
): boolean {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const res = runner("gh", ["pr", "view", prUrl, "--repo", repo, "--json", "state"], { cwd });
    if (res.status === 0) {
      try {
        const parsed = JSON.parse(res.stdout) as { state?: string };
        const state = String(parsed.state ?? "").toUpperCase();
        if (state === "MERGED") return true;
        if (state === "CLOSED") return false;
      } catch {
        const raw = res.stdout.trim().toUpperCase();
        if (raw.includes("MERGED")) return true;
        if (raw.includes("CLOSED")) return false;
      }
    }
    if (Date.now() >= deadline) return false;
    sleepMs(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

export function mergePullRequest(
  runner: CommandRunner,
  repo: string,
  prUrl: string,
  cwd: string,
  timeoutMs: number,
  pollMs: number,
  retryDelayMs: number
): string | null {
  const mergeRes = retryOnce(
    runner,
    "gh",
    ["pr", "merge", prUrl, "--repo", repo, "--rebase", "--delete-branch"],
    { cwd },
    retryDelayMs,
    (r) => isNetworkError(r)
  );
  if (mergeRes.status !== 0) return `gh pr merge failed: ${errorText(mergeRes)}`;
  if (!waitForMerge(runner, repo, prUrl, cwd, timeoutMs, pollMs)) {
    return `PR did not reach MERGED state before timeout: ${prUrl}`;
  }
  return null;
}

export function syncBaseBranch(
  runner: CommandRunner,
  root: string,
  baseBranch: string,
  retryDelayMs: number
): string | null {
  const fetchRes = retryOnce(
    runner,
    "git",
    ["fetch", "origin", baseBranch],
    { cwd: root },
    retryDelayMs,
    () => true
  );
  if (fetchRes.status !== 0) return `git fetch origin ${baseBranch} failed: ${errorText(fetchRes)}`;
  const checkoutRes = runner("git", ["checkout", baseBranch], { cwd: root });
  if (checkoutRes.status !== 0) return `git checkout ${baseBranch} failed: ${errorText(checkoutRes)}`;
  const mergeRes = runner("git", ["merge", "--ff-only", `origin/${baseBranch}`], { cwd: root });
  if (mergeRes.status !== 0) return `git merge --ff-only origin/${baseBranch} failed: ${errorText(mergeRes)}`;
  return null;
}

export function checkoutBaseBestEffort(runner: CommandRunner, root: string, baseBranch: string): void {
  runner("git", ["checkout", baseBranch], { cwd: root });
}

export function resolveMergedPatchCommit(runner: CommandRunner, root: string, patchId: string): string | undefined {
  const res = runner("git", ["log", "-1", "--format=%H", `--grep=apply patch ${patchId}`], { cwd: root });
  if (res.status === 0) {
    const sha = res.stdout.trim().split(/\s+/)[0];
    if (sha) return sha;
  }
  return undefined;
}

export function publishCandidatePatch(
  candidate: CandidateProposal,
  gateDecision: GateDecision,
  options: PublishOptions = {}
): PublishResult {
  const root = options.root ?? process.cwd();
  const baseBranch = options.baseBranch ?? "main";
  const runner = options.runner ?? defaultCommandRunner;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const mergeTimeoutMs = options.mergeTimeoutMs ?? 60_000;
  const mergePollMs = options.mergePollMs ?? 500;
  const branch = safeBranchName(candidate.id);
  const result: PublishResult = {
    success: false,
    fatal: true,
    patch_id: candidate.id,
    mcness_branch: branch,
    reasons: [],
  };
  const fail = (reason: string): PublishResult => {
    result.success = false;
    result.fatal = true;
    result.reasons.push(reason);
    return result;
  };

  const dstackRoot = options.dstackRoot ?? resolveDstackRoot(root);
  if (!dstackRoot) return fail("Dstack repository root not found");

  const mcnessRepo = resolveRepoSlug(root, runner, options.mcnessRepo, "MCNESS_GH_MCNESS_REPO");
  if (!mcnessRepo) return fail("Could not resolve mcness GitHub repository slug");
  const dstackRepo = resolveRepoSlug(dstackRoot, runner, options.dstackRepo, "MCNESS_GH_DSTACK_REPO");
  if (!dstackRepo) return fail("Could not resolve dstack GitHub repository slug");

  const mcnessPreflight = preflightRepo(root, "mcness", baseBranch, runner, retryDelayMs, true);
  if (mcnessPreflight) return fail(mcnessPreflight);
  const dstackPreflight = preflightRepo(dstackRoot, "dstack", baseBranch, runner, retryDelayMs, false);
  if (dstackPreflight) return fail(dstackPreflight);

  const branchRes = runner("git", ["checkout", "-b", branch], { cwd: root });
  if (branchRes.status !== 0) return fail(`mcness git checkout -b failed: ${errorText(branchRes)}`);

  const applyRes = applyPatchCommit(candidate, gateDecision, root);
  if (!applyRes.success || !applyRes.commitHash) {
    checkoutBaseBestEffort(runner, root, baseBranch);
    return fail(`apply failed: ${applyRes.error ?? "unknown error"}`);
  }

  const reportPaths = ["evolution/reports/audit.jsonl", "evolution/reports/last-known-good.json"].filter((p) =>
    existsSync(join(root, p))
  );
  if (reportPaths.length > 0) {
    const addRes = runner("git", ["add", "-A", "--", ...reportPaths], { cwd: root });
    if (addRes.status !== 0) {
      checkoutBaseBestEffort(runner, root, baseBranch);
      return fail(`staging report updates failed: ${errorText(addRes)}`);
    }
    const diffRes = runner("git", ["diff", "--cached", "--quiet", "--", ...reportPaths], { cwd: root });
    if (diffRes.status === 1) {
      const reportMessage = [
        `chore(evolution): record applied patch ${candidate.id}`,
        "",
        `Patch-Id: ${candidate.id}`,
        `Trigger-Signature: ${candidate.trigger_signature}`,
      ].join("\n");
      const commitRes = runner(
        "git",
        ["commit", "-m", reportMessage, "--only", "--", ...reportPaths],
        { cwd: root }
      );
      if (commitRes.status !== 0) {
        checkoutBaseBestEffort(runner, root, baseBranch);
        return fail(`report commit failed: ${errorText(commitRes)}`);
      }
    } else if (diffRes.status !== 0 && diffRes.status !== 1) {
      checkoutBaseBestEffort(runner, root, baseBranch);
      return fail(`report diff check failed: ${errorText(diffRes)}`);
    }
  }

  const pushRes = retryOnce(
    runner,
    "git",
    ["push", "-u", "origin", branch],
    { cwd: root },
    retryDelayMs,
    () => true
  );
  if (pushRes.status !== 0) {
    checkoutBaseBestEffort(runner, root, baseBranch);
    return fail(`mcness git push failed: ${errorText(pushRes)}`);
  }

  if (syncBaseBranch(runner, root, baseBranch, retryDelayMs)) {
    // Checkout of base failed or merge pending; still attempt PR via branch already pushed.
  }

  const mcnessTitle = `evolve(${candidate.target_layer.toLowerCase()}): ${candidate.title} [${candidate.id}]`;
  const mcnessBody = buildPrBody(candidate, gateDecision);
  const mcnessPr = createPullRequest(
    runner,
    mcnessRepo,
    baseBranch,
    branch,
    mcnessTitle,
    mcnessBody,
    root,
    retryDelayMs
  );
  if (!mcnessPr.url) {
    checkoutBaseBestEffort(runner, root, baseBranch);
    return fail(mcnessPr.error ?? "mcness PR creation failed");
  }
  result.mcness_pr = mcnessPr.url;
  const mcnessMergeError = mergePullRequest(
    runner,
    mcnessRepo,
    mcnessPr.url,
    root,
    mergeTimeoutMs,
    mergePollMs,
    retryDelayMs
  );
  if (mcnessMergeError) {
    checkoutBaseBestEffort(runner, root, baseBranch);
    return fail(mcnessMergeError);
  }

  const mcnessSync = syncBaseBranch(runner, root, baseBranch, retryDelayMs);
  if (mcnessSync) return fail(mcnessSync);

  // Checkout base may have happened before PR; drop local branch best-effort.
  runner("git", ["branch", "-D", branch], { cwd: root });

  const mergedCommitHash = resolveMergedPatchCommit(runner, root, candidate.id) ?? applyRes.commitHash;
  result.merged_commit_hash = mergedCommitHash;
  const headRes = runner("git", ["rev-parse", "HEAD"], { cwd: root });
  const mcnessHead = headRes.status === 0 ? headRes.stdout.trim() : mergedCommitHash;

  const dstackBranchRes = runner("git", ["checkout", "-b", branch], { cwd: dstackRoot });
  if (dstackBranchRes.status !== 0) return fail(`dstack git checkout -b failed: ${errorText(dstackBranchRes)}`);

  const mirror = mirrorCandidateToDstack(candidate, dstackRoot, root);
  if (!mirror.success) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail(`dstack mirror failed: ${mirror.reasons.join("; ")}`);
  }

  if (!existsSync(join(dstackRoot, "apps", "mcness"))) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail("dstack submodule path apps/mcness not found");
  }
  const addSubRes = runner("git", ["add", "-A", "--", "apps/mcness"], { cwd: dstackRoot });
  if (addSubRes.status !== 0) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail(`dstack submodule staging failed: ${errorText(addSubRes)}`);
  }
  const lsFilesRes = runner("git", ["ls-files", "--stage", "--", "apps/mcness"], { cwd: dstackRoot });
  if (lsFilesRes.status !== 0 || !lsFilesRes.stdout.includes(`160000 ${mcnessHead} `)) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail(
      `dstack apps/mcness pointer does not match merged mcness HEAD ${mcnessHead}: ${lsFilesRes.stdout.trim()}`
    );
  }

  const dstackPaths = ["apps/mcness", ...mirror.changed_paths.filter((p) => p !== "apps/mcness")];
  const dstackAdd = runner("git", ["add", "-A", "--", ...dstackPaths], { cwd: dstackRoot });
  if (dstackAdd.status !== 0) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail(`dstack staging failed: ${errorText(dstackAdd)}`);
  }
  const dstackStatus = runner("git", ["status", "--porcelain"], { cwd: dstackRoot });
  if (dstackStatus.status !== 0) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail(`dstack git status failed: ${errorText(dstackStatus)}`);
  }
  if (dstackStatus.stdout.trim().length === 0) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail("dstack publish produced no changes");
  }

  const dstackCommitMessage = [
    `evolve(${candidate.target_layer.toLowerCase()}): sync patch ${candidate.id}`,
    "",
    `Patch-Id: ${candidate.id}`,
    `Trigger-Signature: ${candidate.trigger_signature}`,
    `Mcness-Commit: ${mergedCommitHash}`,
    `Candidate-Title: ${candidate.title}`,
    "",
    candidate.description,
  ].join("\n");
  const dstackCommit = runner("git", ["commit", "-m", dstackCommitMessage], { cwd: dstackRoot });
  if (dstackCommit.status !== 0) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail(`dstack commit failed: ${errorText(dstackCommit)}`);
  }

  const dstackPush = retryOnce(
    runner,
    "git",
    ["push", "-u", "origin", branch],
    { cwd: dstackRoot },
    retryDelayMs,
    () => true
  );
  if (dstackPush.status !== 0) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail(`dstack git push failed: ${errorText(dstackPush)}`);
  }
  checkoutBaseBestEffort(runner, dstackRoot, baseBranch);

  const dstackTitle = `evolve(${candidate.target_layer.toLowerCase()}): sync ${candidate.id} from mcness`;
  const dstackBody = buildPrBody(candidate, gateDecision, mergedCommitHash);
  const dstackPr = createPullRequest(
    runner,
    dstackRepo,
    baseBranch,
    branch,
    dstackTitle,
    dstackBody,
    dstackRoot,
    retryDelayMs
  );
  if (!dstackPr.url) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail(dstackPr.error ?? "dstack PR creation failed");
  }
  result.dstack_pr = dstackPr.url;
  const dstackMergeError = mergePullRequest(
    runner,
    dstackRepo,
    dstackPr.url,
    dstackRoot,
    mergeTimeoutMs,
    mergePollMs,
    retryDelayMs
  );
  if (dstackMergeError) {
    checkoutBaseBestEffort(runner, dstackRoot, baseBranch);
    return fail(dstackMergeError);
  }

  const dstackSync = syncBaseBranch(runner, dstackRoot, baseBranch, retryDelayMs);
  if (dstackSync) return fail(dstackSync);
  runner("git", ["branch", "-D", branch], { cwd: dstackRoot });

  const deployRes = deployCandidate(
    candidate,
    options.piAgentRoot ?? getPiAgentRoot(),
    root,
    true,
    { mirrorDstack: true }
  );
  if (!deployRes.deployed) {
    result.deployed_artifacts = 0;
    return fail(`runtime deploy failed after merge: ${deployRes.reasons.join("; ")}`);
  }
  result.deployed_artifacts = deployRes.deployed_artifacts.length;
  result.success = true;
  result.fatal = false;
  return result;
}
