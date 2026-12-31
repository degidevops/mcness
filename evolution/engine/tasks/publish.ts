import { defineTask, type JsonObject, type TaskRuntime } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { CandidateProposal } from "../../builder/propose.ts";
import {
  buildPrBody,
  checkoutBaseBestEffort,
  createPullRequest,
  defaultCommandRunner,
  errorText,
  mergePullRequest,
  preflightRepo,
  resolveMergedPatchCommit,
  resolveRepoSlug,
  retryOnce,
  syncBaseBranch,
  type CommandRunner,
} from "../../builder/enforce/publish.ts";
import { mirrorCandidateToDstack, resolveDstackRoot } from "../../builder/enforce/deploy.ts";
import {
  PublishStateDoc,
  mergePublishEntry,
  readPublishState,
  toJsonValue,
  type PublishStateEntryValue,
} from "../docs.ts";
import { gateDecisionFromJson, type GateDecisionJson } from "./apply.ts";
import { proposalFromJson } from "../proposal-json.ts";

export interface PublishTaskDeps {
  root?: string;
  runner?: CommandRunner;
  retryDelayMs?: number;
  mergeTimeoutMs?: number;
  mergePollMs?: number;
}

export interface PublishTaskInput extends JsonObject {
  proposal: JsonValue;
  gateDecision: GateDecisionJson;
  root?: string;
  baseBranch?: string;
}

export type PublishTaskState =
  | { phase: "mcness_prepare" }
  | { phase: "mcness_merge" }
  | { phase: "dstack_prepare" }
  | { phase: "dstack_merge" };

export interface PublishTaskResult {
  success: boolean;
  fatal: boolean;
  patch_id: string;
  mcness_pr?: string;
  mcness_merge_sha?: string;
  mcness_head?: string;
  dstack_pr?: string;
  dstack_merge_sha?: string;
  reasons: string[];
}

type PrState = "OPEN" | "MERGED" | "CLOSED" | "UNKNOWN";

function prState(runner: CommandRunner, repo: string, prUrl: string, cwd: string): PrState {
  const res = runner("gh", ["pr", "view", prUrl, "--repo", repo, "--json", "state"], { cwd });
  if (res.status !== 0) return "UNKNOWN";
  try {
    const parsed = JSON.parse(res.stdout) as { state?: string };
    const state = String(parsed.state ?? "").toUpperCase();
    if (state === "OPEN" || state === "MERGED" || state === "CLOSED") return state;
  } catch {
    const raw = res.stdout.trim().toUpperCase();
    if (raw.includes("MERGED")) return "MERGED";
    if (raw.includes("CLOSED")) return "CLOSED";
    if (raw.includes("OPEN")) return "OPEN";
  }
  return "UNKNOWN";
}

function findPullRequest(runner: CommandRunner, repo: string, branch: string, cwd: string): string | undefined {
  const res = runner(
    "gh",
    ["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", "url,state"],
    { cwd },
  );
  if (res.status !== 0) return undefined;
  try {
    const parsed = JSON.parse(res.stdout) as Array<{ url?: string; state?: string }>;
    if (!Array.isArray(parsed)) return undefined;
    const preferred =
      parsed.find((entry) => String(entry.state ?? "").toUpperCase() === "MERGED") ??
      parsed.find((entry) => String(entry.state ?? "").toUpperCase() === "OPEN") ??
      parsed[0];
    return typeof preferred?.url === "string" ? preferred.url : undefined;
  } catch {
    return undefined;
  }
}

function existingSyncCommit(runner: CommandRunner, root: string, patchId: string): string | undefined {
  const res = runner("git", ["log", "-1", "--format=%H", "--fixed-strings", `--grep=sync patch ${patchId}`], {
    cwd: root,
  });
  if (res.status !== 0) return undefined;
  const sha = res.stdout.trim().split(/\s+/)[0];
  return sha || undefined;
}

function cleanEntry(entry: PublishStateEntryValue): PublishStateEntryValue {
  return mergePublishEntry(entry, {}, entry.updated_at);
}

export function createPublishTask(deps: PublishTaskDeps = {}) {
  const runner = deps.runner ?? defaultCommandRunner;
  const retryDelayMs = deps.retryDelayMs ?? 500;
  const mergeTimeoutMs = deps.mergeTimeoutMs ?? 60_000;
  const mergePollMs = deps.mergePollMs ?? 500;

  type PublishRuntime = TaskRuntime<PublishTaskInput, PublishTaskState, PublishTaskResult, {}>;
  const fail = async (
    runtime: PublishRuntime,
    context: Context,
    patchId: string,
    reason: string,
  ): Promise<void> => {
    await runtime.commit(
      async (tx) => {
        const doc = await tx.doc(PublishStateDoc);
        const entries = readPublishState(doc);
        const current = entries[patchId];
        if (current) {
          const next = mergePublishEntry(
            cleanEntry(current),
            { error: reason },
            new Date(runtime.now()).toISOString(),
          );
          doc.entries = toJsonValue({ ...entries, [patchId]: next });
        }
        return {
          status: "terminal",
          outcome: {
            status: "completed",
            result: {
              success: false,
              fatal: true,
              patch_id: patchId,
              reasons: [reason],
            },
          },
        };
      },
      context,
    );
  };

  return defineTask<PublishTaskInput, PublishTaskState, PublishTaskResult>({
    name: "mcness.publish",
    version: 1,
    initial: () => ({ phase: "mcness_prepare" }),
    phases: {
      mcness_prepare: async (task, runtime, context) => {
        const proposal = proposalFromJson(task.input.proposal);
        if (!proposal) {
          await fail(runtime, context, "", "Invalid proposal payload");
          return;
        }
        const gateDecision = gateDecisionFromJson(task.input.gateDecision);
        if (!gateDecision) {
          await fail(runtime, context, proposal.id, "Invalid gate decision payload");
          return;
        }
        const root = task.input.root ?? deps.root ?? process.cwd();
        const baseBranch = task.input.baseBranch ?? "main";
        const entry = readPublishState(await runtime.snapshot(PublishStateDoc, context))[proposal.id];
        if (!entry?.applied_commit) {
          await fail(runtime, context, proposal.id, "Patch has not been applied");
          return;
        }
        if (entry.mcness_pr) {
          await runtime.commit(
            () => ({ status: "running", checkpoint: { phase: "mcness_merge" } }),
            context,
          );
          return;
        }

        const mcnessRepo = resolveRepoSlug(root, runner, undefined, "MCNESS_GH_MCNESS_REPO");
        if (!mcnessRepo) {
          await fail(runtime, context, proposal.id, "Could not resolve mcness GitHub repository slug");
          return;
        }
        const dstackRoot = resolveDstackRoot(root);
        if (!dstackRoot) {
          await fail(runtime, context, proposal.id, "Dstack repository root not found");
          return;
        }

        const branchRes = runner("git", ["branch", "--show-current"], { cwd: root });
        if (branchRes.status !== 0) {
          await fail(runtime, context, proposal.id, `mcness git branch check failed: ${errorText(branchRes)}`);
          return;
        }
        const currentBranch = branchRes.stdout.trim();
        if (currentBranch !== entry.branch) {
          if (currentBranch !== baseBranch) {
            await fail(
              runtime,
              context,
              proposal.id,
              `mcness must be on ${baseBranch} or ${entry.branch} before publishing (currently ${currentBranch || "detached"})`,
            );
            return;
          }
          const checkoutRes = runner("git", ["checkout", entry.branch], { cwd: root });
          if (checkoutRes.status !== 0) {
            const createRes = runner("git", ["checkout", "-b", entry.branch, entry.applied_commit], { cwd: root });
            if (createRes.status !== 0) {
              await fail(
                runtime,
                context,
                proposal.id,
                `mcness git checkout ${entry.branch} failed: ${errorText(createRes)}`,
              );
              return;
            }
          }
        }

        const pushRes = retryOnce(
          runner,
          "git",
          ["push", "-u", "origin", entry.branch],
          { cwd: root },
          retryDelayMs,
          () => true,
        );
        if (pushRes.status !== 0) {
          await fail(runtime, context, proposal.id, `mcness git push failed: ${errorText(pushRes)}`);
          return;
        }

        let prUrl = findPullRequest(runner, mcnessRepo, entry.branch, root);
        if (prUrl) {
          const state = prState(runner, mcnessRepo, prUrl, root);
          if (state === "CLOSED") {
            await fail(runtime, context, proposal.id, `mcness PR is closed: ${prUrl}`);
            return;
          }
        } else {
          const title = `evolve(${proposal.target_layer.toLowerCase()}): ${proposal.title} [${proposal.id}]`;
          const created = createPullRequest(
            runner,
            mcnessRepo,
            baseBranch,
            entry.branch,
            title,
            buildPrBody(proposal, gateDecision),
            root,
            retryDelayMs,
          );
          if (!created.url) {
            await fail(runtime, context, proposal.id, created.error ?? "mcness PR creation failed");
            return;
          }
          prUrl = created.url;
        }

        const nowIso = new Date(runtime.now()).toISOString();
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(PublishStateDoc);
          const entries = readPublishState(doc);
          const current = entries[proposal.id];
          if (!current) return undefined;
          const next = mergePublishEntry(current, { mcness_pr: prUrl, stage: "mcness_pr" }, nowIso);
          doc.entries = toJsonValue({ ...entries, [proposal.id]: next });
          return { status: "running", checkpoint: { phase: "mcness_merge" } };
        }, context);
      },

      mcness_merge: async (task, runtime, context) => {
        const proposal = proposalFromJson(task.input.proposal);
        if (!proposal) {
          await fail(runtime, context, "", "Invalid proposal payload");
          return;
        }
        const root = task.input.root ?? deps.root ?? process.cwd();
        const baseBranch = task.input.baseBranch ?? "main";
        const entry = readPublishState(await runtime.snapshot(PublishStateDoc, context))[proposal.id];
        if (!entry?.mcness_pr) {
          await fail(runtime, context, proposal.id, "mcness PR id missing from publish state");
          return;
        }
        const mcnessRepo = resolveRepoSlug(root, runner, undefined, "MCNESS_GH_MCNESS_REPO");
        if (!mcnessRepo) {
          await fail(runtime, context, proposal.id, "Could not resolve mcness GitHub repository slug");
          return;
        }
        const state = prState(runner, mcnessRepo, entry.mcness_pr, root);
        if (state === "CLOSED") {
          await fail(runtime, context, proposal.id, `mcness PR is closed: ${entry.mcness_pr}`);
          return;
        }
        if (state !== "MERGED") {
          const mergeError = mergePullRequest(
            runner,
            mcnessRepo,
            entry.mcness_pr,
            root,
            mergeTimeoutMs,
            mergePollMs,
            retryDelayMs,
          );
          if (mergeError) {
            await fail(runtime, context, proposal.id, mergeError);
            return;
          }
        }
        const syncError = syncBaseBranch(runner, root, baseBranch, retryDelayMs);
        if (syncError) {
          await fail(runtime, context, proposal.id, syncError);
          return;
        }
        runner("git", ["branch", "-D", entry.branch], { cwd: root });
        const mergedCommit =
          resolveMergedPatchCommit(runner, root, proposal.id) ?? entry.applied_commit;
        const headRes = runner("git", ["rev-parse", "HEAD"], { cwd: root });
        const mcnessHead = headRes.status === 0 ? headRes.stdout.trim() : mergedCommit;
        const nowIso = new Date(runtime.now()).toISOString();
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(PublishStateDoc);
          const entries = readPublishState(doc);
          const current = entries[proposal.id];
          if (!current) return undefined;
          const next = mergePublishEntry(
            current,
            { mcness_merge_sha: mergedCommit, mcness_head: mcnessHead, stage: "mcness_merged" },
            nowIso,
          );
          doc.entries = toJsonValue({ ...entries, [proposal.id]: next });
          return { status: "running", checkpoint: { phase: "dstack_prepare" } };
        }, context);
      },

      dstack_prepare: async (task, runtime, context) => {
        const proposal = proposalFromJson(task.input.proposal);
        if (!proposal) {
          await fail(runtime, context, "", "Invalid proposal payload");
          return;
        }
        const root = task.input.root ?? deps.root ?? process.cwd();
        const baseBranch = task.input.baseBranch ?? "main";
        const entry = readPublishState(await runtime.snapshot(PublishStateDoc, context))[proposal.id];
        if (!entry?.mcness_head) {
          await fail(runtime, context, proposal.id, "mcness merged head missing from publish state");
          return;
        }
        if (entry.dstack_pr) {
          await runtime.commit(
            () => ({ status: "running", checkpoint: { phase: "dstack_merge" } }),
            context,
          );
          return;
        }
        const dstackRoot = resolveDstackRoot(root);
        if (!dstackRoot) {
          await fail(runtime, context, proposal.id, "Dstack repository root not found");
          return;
        }
        const dstackRepo = resolveRepoSlug(dstackRoot, runner, undefined, "MCNESS_GH_DSTACK_REPO");
        if (!dstackRepo) {
          await fail(runtime, context, proposal.id, "Could not resolve dstack GitHub repository slug");
          return;
        }

        const branchRes = runner("git", ["branch", "--show-current"], { cwd: dstackRoot });
        if (branchRes.status !== 0) {
          await fail(runtime, context, proposal.id, `dstack git branch check failed: ${errorText(branchRes)}`);
          return;
        }
        const currentBranch = branchRes.stdout.trim();
        if (currentBranch !== entry.branch) {
          if (currentBranch !== baseBranch) {
            await fail(
              runtime,
              context,
              proposal.id,
              `dstack must be on ${baseBranch} or ${entry.branch} before publishing (currently ${currentBranch || "detached"})`,
            );
            return;
          }
          const preflight = preflightRepo(
            dstackRoot,
            "dstack",
            baseBranch,
            runner,
            retryDelayMs,
            false,
            new Set(["apps/mcness"]),
          );
          if (preflight) {
            await fail(runtime, context, proposal.id, preflight);
            return;
          }
          const branchExists =
            runner("git", ["rev-parse", "--verify", `refs/heads/${entry.branch}`], { cwd: dstackRoot }).status === 0;
          const checkoutRes = branchExists
            ? runner("git", ["checkout", entry.branch], { cwd: dstackRoot })
            : runner("git", ["checkout", "-b", entry.branch], { cwd: dstackRoot });
          if (checkoutRes.status !== 0) {
            await fail(
              runtime,
              context,
              proposal.id,
              `dstack git checkout ${entry.branch} failed: ${errorText(checkoutRes)}`,
            );
            return;
          }
        }

        const mirror = mirrorCandidateToDstack(proposal, dstackRoot, root);
        if (!mirror.success) {
          await fail(
            runtime,
            context,
            proposal.id,
            `dstack mirror failed: ${mirror.reasons.join("; ")}`,
          );
          return;
        }
        const addSubRes = runner("git", ["add", "-A", "--", "apps/mcness"], { cwd: dstackRoot });
        if (addSubRes.status !== 0) {
          await fail(runtime, context, proposal.id, `dstack submodule staging failed: ${errorText(addSubRes)}`);
          return;
        }
        const lsFilesRes = runner("git", ["ls-files", "--stage", "--", "apps/mcness"], { cwd: dstackRoot });
        if (lsFilesRes.status !== 0 || !lsFilesRes.stdout.includes(`160000 ${entry.mcness_head} `)) {
          await fail(
            runtime,
            context,
            proposal.id,
            `dstack apps/mcness pointer does not match merged mcness HEAD ${entry.mcness_head}: ${lsFilesRes.stdout.trim()}`,
          );
          return;
        }

        const dstackPaths = ["apps/mcness", ...mirror.changed_paths.filter((path) => path !== "apps/mcness")];
        const dstackAdd = runner("git", ["add", "-A", "--", ...dstackPaths], { cwd: dstackRoot });
        if (dstackAdd.status !== 0) {
          await fail(runtime, context, proposal.id, `dstack staging failed: ${errorText(dstackAdd)}`);
          return;
        }
        const dstackStatus = runner("git", ["status", "--porcelain"], { cwd: dstackRoot });
        if (dstackStatus.status !== 0) {
          await fail(runtime, context, proposal.id, `dstack git status failed: ${errorText(dstackStatus)}`);
          return;
        }
        if (dstackStatus.stdout.trim().length > 0) {
          const dstackCommitMessage = [
            `evolve(${proposal.target_layer.toLowerCase()}): sync patch ${proposal.id}`,
            "",
            `Patch-Id: ${proposal.id}`,
            `Trigger-Signature: ${proposal.trigger_signature}`,
            `Mcness-Commit: ${entry.mcness_head}`,
            `Candidate-Title: ${proposal.title}`,
            "",
            proposal.description,
          ].join("\n");
          const dstackCommit = runner("git", ["commit", "-m", dstackCommitMessage], { cwd: dstackRoot });
          if (dstackCommit.status !== 0) {
            await fail(runtime, context, proposal.id, `dstack commit failed: ${errorText(dstackCommit)}`);
            return;
          }
        } else if (!existingSyncCommit(runner, dstackRoot, proposal.id)) {
          await fail(runtime, context, proposal.id, "dstack publish produced no changes");
          return;
        }

        const dstackPush = retryOnce(
          runner,
          "git",
          ["push", "-u", "origin", entry.branch],
          { cwd: dstackRoot },
          retryDelayMs,
          () => true,
        );
        if (dstackPush.status !== 0) {
          await fail(runtime, context, proposal.id, `dstack git push failed: ${errorText(dstackPush)}`);
          return;
        }
        checkoutBaseBestEffort(runner, dstackRoot, baseBranch);

        let prUrl = findPullRequest(runner, dstackRepo, entry.branch, dstackRoot);
        if (prUrl) {
          const state = prState(runner, dstackRepo, prUrl, dstackRoot);
          if (state === "CLOSED") {
            await fail(runtime, context, proposal.id, `dstack PR is closed: ${prUrl}`);
            return;
          }
        } else {
          const title = `evolve(${proposal.target_layer.toLowerCase()}): sync ${proposal.id} from mcness`;
          const created = createPullRequest(
            runner,
            dstackRepo,
            baseBranch,
            entry.branch,
            title,
            buildPrBody(proposal, gateDecisionFromJson(task.input.gateDecision) ?? {
              passed: true,
              reasons: [],
              before_score: 0,
              after_score: 0,
            }, entry.mcness_head),
            dstackRoot,
            retryDelayMs,
          );
          if (!created.url) {
            await fail(runtime, context, proposal.id, created.error ?? "dstack PR creation failed");
            return;
          }
          prUrl = created.url;
        }

        const nowIso = new Date(runtime.now()).toISOString();
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(PublishStateDoc);
          const entries = readPublishState(doc);
          const current = entries[proposal.id];
          if (!current) return undefined;
          const next = mergePublishEntry(
            current,
            { dstack_branch: entry.branch, dstack_pr: prUrl, stage: "dstack_pr" },
            nowIso,
          );
          doc.entries = toJsonValue({ ...entries, [proposal.id]: next });
          return { status: "running", checkpoint: { phase: "dstack_merge" } };
        }, context);
      },

      dstack_merge: async (task, runtime, context) => {
        const proposal = proposalFromJson(task.input.proposal);
        if (!proposal) {
          await fail(runtime, context, "", "Invalid proposal payload");
          return;
        }
        const root = task.input.root ?? deps.root ?? process.cwd();
        const baseBranch = task.input.baseBranch ?? "main";
        const entry = readPublishState(await runtime.snapshot(PublishStateDoc, context))[proposal.id];
        if (!entry?.dstack_pr) {
          await fail(runtime, context, proposal.id, "dstack PR id missing from publish state");
          return;
        }
        const dstackRoot = resolveDstackRoot(root);
        if (!dstackRoot) {
          await fail(runtime, context, proposal.id, "Dstack repository root not found");
          return;
        }
        const dstackRepo = resolveRepoSlug(dstackRoot, runner, undefined, "MCNESS_GH_DSTACK_REPO");
        if (!dstackRepo) {
          await fail(runtime, context, proposal.id, "Could not resolve dstack GitHub repository slug");
          return;
        }
        const state = prState(runner, dstackRepo, entry.dstack_pr, dstackRoot);
        if (state === "CLOSED") {
          await fail(runtime, context, proposal.id, `dstack PR is closed: ${entry.dstack_pr}`);
          return;
        }
        if (state !== "MERGED") {
          const mergeError = mergePullRequest(
            runner,
            dstackRepo,
            entry.dstack_pr,
            dstackRoot,
            mergeTimeoutMs,
            mergePollMs,
            retryDelayMs,
          );
          if (mergeError) {
            await fail(runtime, context, proposal.id, mergeError);
            return;
          }
        }
        const syncError = syncBaseBranch(runner, dstackRoot, baseBranch, retryDelayMs);
        if (syncError) {
          await fail(runtime, context, proposal.id, syncError);
          return;
        }
        runner("git", ["branch", "-D", entry.branch], { cwd: dstackRoot });
        const headRes = runner("git", ["rev-parse", "HEAD"], { cwd: dstackRoot });
        const dstackMergeSha = headRes.status === 0 ? headRes.stdout.trim() : entry.dstack_pr;
        const nowIso = new Date(runtime.now()).toISOString();
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(PublishStateDoc);
          const entries = readPublishState(doc);
          const current = entries[proposal.id];
          if (!current) return undefined;
          const next = mergePublishEntry(
            current,
            { dstack_merge_sha: dstackMergeSha, stage: "published" },
            nowIso,
          );
          doc.entries = toJsonValue({ ...entries, [proposal.id]: next });
          return {
            status: "terminal",
            outcome: {
              status: "completed",
              result: {
                success: true,
                fatal: false,
                patch_id: proposal.id,
                ...(entry.mcness_pr ? { mcness_pr: entry.mcness_pr } : {}),
                ...(entry.mcness_merge_sha ? { mcness_merge_sha: entry.mcness_merge_sha } : {}),
                ...(entry.mcness_head ? { mcness_head: entry.mcness_head } : {}),
                dstack_pr: entry.dstack_pr,
                dstack_merge_sha: dstackMergeSha,
                reasons: [],
              },
            },
          };
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "publish aborted" } }),
        context,
      );
    },
  });
}
