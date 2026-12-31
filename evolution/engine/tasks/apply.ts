import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineTask, type JsonObject, type TaskRuntime } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { applyPatchCommit } from "../../builder/enforce/apply.ts";
import type { GateDecision } from "../../builder/enforce/gate.ts";
import {
  checkoutBaseBestEffort,
  defaultCommandRunner,
  errorText,
  preflightRepo,
  safeBranchName,
  type CommandRunner,
} from "../../builder/enforce/publish.ts";
import { PublishStateDoc, readPublishState, toJsonValue, type PublishStateEntryValue } from "../docs.ts";
import { proposalFromJson } from "../proposal-json.ts";
import { envelopeCandidatePath, parseEnvelopeApprovalPayload } from "../envelope.ts";

export interface GateDecisionJson extends JsonObject {
  passed: boolean;
  reasons: string[];
  before_score: number;
  after_score: number;
}

export function gateDecisionFromJson(value: unknown): GateDecision | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.passed !== "boolean") return undefined;
  if (typeof record.before_score !== "number" || !Number.isFinite(record.before_score)) return undefined;
  if (typeof record.after_score !== "number" || !Number.isFinite(record.after_score)) return undefined;
  if (!Array.isArray(record.reasons) || !record.reasons.every((reason) => typeof reason === "string")) {
    return undefined;
  }
  return {
    passed: record.passed,
    reasons: record.reasons,
    before_score: record.before_score,
    after_score: record.after_score,
  };
}

export interface ApplyTaskDeps {
  root?: string;
  runner?: CommandRunner;
  retryDelayMs?: number;
  db?: SqliteDatabase;
}

export interface ApplyTaskInput extends JsonObject {
  proposal: JsonValue;
  gateDecision: GateDecisionJson;
  root?: string;
  baseBranch?: string;
}

export interface ApplyTaskState {
  phase: "apply";
}

export interface ApplyTaskResult {
  applied: boolean;
  patch_id: string;
  branch?: string;
  applied_commit?: string;
  branch_head?: string;
  reasons: string[];
}

type ApplyRuntime = TaskRuntime<ApplyTaskInput, ApplyTaskState, ApplyTaskResult, {}>;

function commitResult(runtime: ApplyRuntime, context: Context, result: ApplyTaskResult): Promise<void> {
  return runtime.commit(
    () => ({ status: "terminal", outcome: { status: "completed", result } }),
    context,
  );
}

function withPublishEntry(
  entries: Record<string, PublishStateEntryValue>,
  patchId: string,
  entry: PublishStateEntryValue,
): Record<string, PublishStateEntryValue> {
  return { ...entries, [patchId]: entry };
}

function withoutError(entry: PublishStateEntryValue): PublishStateEntryValue {
  const next: PublishStateEntryValue = {
    patch_id: entry.patch_id,
    branch: entry.branch,
    base_branch: entry.base_branch,
    applied_commit: entry.applied_commit,
    stage: entry.stage,
    updated_at: entry.updated_at,
  };
  if (entry.branch_head !== undefined) next.branch_head = entry.branch_head;
  if (entry.mcness_pr !== undefined) next.mcness_pr = entry.mcness_pr;
  if (entry.mcness_merge_sha !== undefined) next.mcness_merge_sha = entry.mcness_merge_sha;
  if (entry.mcness_head !== undefined) next.mcness_head = entry.mcness_head;
  if (entry.dstack_branch !== undefined) next.dstack_branch = entry.dstack_branch;
  if (entry.dstack_pr !== undefined) next.dstack_pr = entry.dstack_pr;
  if (entry.dstack_merge_sha !== undefined) next.dstack_merge_sha = entry.dstack_merge_sha;
  if (entry.deployed !== undefined) next.deployed = entry.deployed;
  if (entry.deployed_artifacts !== undefined) next.deployed_artifacts = entry.deployed_artifacts;
  return next;
}

export function createApplyTask(deps: ApplyTaskDeps = {}) {
  const runner = deps.runner ?? defaultCommandRunner;
  const retryDelayMs = deps.retryDelayMs ?? 500;

  return defineTask<ApplyTaskInput, ApplyTaskState, ApplyTaskResult>({
    name: "mcness.apply",
    version: 1,
    initial: () => ({ phase: "apply" }),
    phases: {
      apply: async (task, runtime, context) => {
        const proposal = proposalFromJson(task.input.proposal);
        if (!proposal) {
          await commitResult(runtime, context, {
            applied: false,
            patch_id: "",
            reasons: ["Invalid proposal payload"],
          });
          return;
        }
        const gateDecision = gateDecisionFromJson(task.input.gateDecision);
        if (!gateDecision) {
          await commitResult(runtime, context, {
            applied: false,
            patch_id: proposal.id,
            reasons: ["Invalid gate decision payload"],
          });
          return;
        }
        if (envelopeCandidatePath(proposal)) {
          const approvalId = proposal.owner_approval_id;
          const row =
            approvalId && deps.db
              ? await deps.db.get<{ status: string; payload: string }>(
                  "SELECT status, payload FROM mcness_approvals WHERE id = ? AND kind = 'envelope'",
                  approvalId,
                )
              : undefined;
          const parsed = row ? parseEnvelopeApprovalPayload(row.payload) : null;
          const approved =
            row !== undefined &&
            (row.status === "approved" || row.status === "applied") &&
            parsed !== null &&
            parsed.candidate.id === proposal.id &&
            parsed.candidate.owner_approval_id === approvalId &&
            JSON.stringify(parsed.candidate.changes) === JSON.stringify(proposal.changes);
          if (!approved) {
            await commitResult(runtime, context, {
              applied: false,
              patch_id: proposal.id,
              reasons: ["Envelope change requires an approved owner approval record"],
            });
            return;
          }
        }
        const root = task.input.root ?? deps.root ?? process.cwd();
        const baseBranch = task.input.baseBranch ?? "main";
        const branch = safeBranchName(proposal.id);
        const existing = readPublishState(await runtime.snapshot(PublishStateDoc, context))[proposal.id];
        if (existing?.applied_commit) {
          const exists =
            runner("git", ["cat-file", "-e", `${existing.applied_commit}^{commit}`], { cwd: root }).status === 0;
          if (exists) {
            await commitResult(runtime, context, {
              applied: true,
              patch_id: proposal.id,
              branch: existing.branch,
              applied_commit: existing.applied_commit,
              ...(existing.branch_head !== undefined ? { branch_head: existing.branch_head } : {}),
              reasons: [],
            });
            return;
          }
        }

        const fail = async (reason: string): Promise<void> => {
          checkoutBaseBestEffort(runner, root, baseBranch);
          await commitResult(runtime, context, {
            applied: false,
            patch_id: proposal.id,
            branch,
            reasons: [reason],
          });
        };

        const currentBranchRes = runner("git", ["branch", "--show-current"], { cwd: root });
        if (currentBranchRes.status !== 0) {
          await fail(`mcness git branch check failed: ${errorText(currentBranchRes)}`);
          return;
        }
        const currentBranch = currentBranchRes.stdout.trim();
        const branchExists =
          runner("git", ["rev-parse", "--verify", `refs/heads/${branch}`], { cwd: root }).status === 0;

        if (currentBranch !== branch) {
          if (currentBranch !== baseBranch) {
            await fail(
              `mcness must be on ${baseBranch} or ${branch} before apply (currently ${currentBranch || "detached"})`,
            );
            return;
          }
          const preflight = preflightRepo(root, "mcness", baseBranch, runner, retryDelayMs, true);
          if (preflight) {
            await commitResult(runtime, context, {
              applied: false,
              patch_id: proposal.id,
              branch,
              reasons: [preflight],
            });
            return;
          }
          const checkoutRes = branchExists
            ? runner("git", ["checkout", branch], { cwd: root })
            : runner("git", ["checkout", "-b", branch], { cwd: root });
          if (checkoutRes.status !== 0) {
            await fail(`mcness git checkout ${branch} failed: ${errorText(checkoutRes)}`);
            return;
          }
        }

        const existingCommitRes = runner(
          "git",
          ["log", "-1", "--format=%H", "--fixed-strings", `--grep=apply patch ${proposal.id}`],
          { cwd: root },
        );
        let appliedCommit =
          existingCommitRes.status === 0 ? existingCommitRes.stdout.trim().split(/\s+/)[0] : "";
        if (!appliedCommit) {
          const applyRes = applyPatchCommit(proposal, gateDecision, root);
          if (!applyRes.success || !applyRes.commitHash) {
            await fail(`apply failed: ${applyRes.error ?? "unknown error"}`);
            return;
          }
          appliedCommit = applyRes.commitHash;
        }

        const reportPaths = ["evolution/reports/audit.jsonl", "evolution/reports/last-known-good.json"].filter(
          (path) => existsSync(join(root, path)),
        );
        if (reportPaths.length > 0) {
          const addRes = runner("git", ["add", "-A", "--", ...reportPaths], { cwd: root });
          if (addRes.status !== 0) {
            await fail(`staging report updates failed: ${errorText(addRes)}`);
            return;
          }
          const diffRes = runner("git", ["diff", "--cached", "--quiet", "--", ...reportPaths], { cwd: root });
          if (diffRes.status === 1) {
            const reportMessage = [
              `chore(evolution): record applied patch ${proposal.id}`,
              "",
              `Patch-Id: ${proposal.id}`,
              `Trigger-Signature: ${proposal.trigger_signature}`,
            ].join("\n");
            const commitRes = runner("git", ["commit", "-m", reportMessage, "--only", "--", ...reportPaths], {
              cwd: root,
            });
            if (commitRes.status !== 0) {
              await fail(`report commit failed: ${errorText(commitRes)}`);
              return;
            }
          } else if (diffRes.status !== 0) {
            await fail(`report diff check failed: ${errorText(diffRes)}`);
            return;
          }
        }

        const headRes = runner("git", ["rev-parse", "HEAD"], { cwd: root });
        const branchHead = headRes.status === 0 ? headRes.stdout.trim() : appliedCommit;
        const nowIso = new Date(runtime.now()).toISOString();
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(PublishStateDoc);
          const entries = readPublishState(doc);
          const prior = entries[proposal.id];
          const base: PublishStateEntryValue = prior ?? {
            patch_id: proposal.id,
            branch,
            base_branch: baseBranch,
            applied_commit: appliedCommit,
            stage: "applied",
            updated_at: nowIso,
          };
          const next = withoutError({
            ...base,
            patch_id: proposal.id,
            branch,
            base_branch: baseBranch,
            applied_commit: appliedCommit,
            branch_head: branchHead,
            stage: "applied",
            updated_at: nowIso,
          });
          doc.entries = toJsonValue(withPublishEntry(entries, proposal.id, next));
          return {
            status: "terminal",
            outcome: {
              status: "completed",
              result: {
                applied: true,
                patch_id: proposal.id,
                branch,
                applied_commit: appliedCommit,
                branch_head: branchHead,
                reasons: [],
              },
            },
          };
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "apply aborted" } }),
        context,
      );
    },
  });
}
