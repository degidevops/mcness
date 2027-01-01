import { defineTask, type JsonObject, type TaskId } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { processSpool, type SpoolRequest } from "../spool.ts";
import type { EnginePaths } from "../storage.ts";
import { parseEnvelopeApprovalPayload } from "../envelope.ts";
import { proposalJsonToJsonValue, proposalToJson } from "../proposal-json.ts";
import type { createApplyTask } from "./apply.ts";
import type { createPublishTask } from "./publish.ts";

export interface ControlTarget {
  pid: number;
  token: string;
}

export async function applyControlRequest(
  db: SqliteDatabase,
  request: SpoolRequest,
  target?: ControlTarget,
  now: () => number = Date.now,
): Promise<"handled" | "stop" | "ignored"> {
  if (request.action === "stop") {
    if (target) {
      const pid = request.payload.pid;
      const token = request.payload.token;
      if (typeof pid === "number" && pid !== target.pid) return "ignored";
      if (typeof token === "string" && token !== target.token) return "ignored";
    }
    return "stop";
  }
  const approvalId = request.payload.approvalId;
  if (typeof approvalId !== "string") return "ignored";
  const iso = new Date(now()).toISOString();
  const status = request.action === "approve" ? "approved" : "rejected";
  const decision = typeof request.payload.decision === "string" ? request.payload.decision : null;
  await db.run(
    `UPDATE mcness_approvals SET status = ?, decided_at = ?, decision = ?
     WHERE id = ? AND status = 'pending'`,
    status,
    iso,
    decision,
    approvalId,
  );
  return "handled";
}

export interface ControlServiceDeps {
  db: SqliteDatabase;
  paths: EnginePaths;
  tickMs: number;
  pid: number;
  token: string;
  onStop: () => void;
  once?: boolean;
  root?: string;
  applyTask?: ReturnType<typeof createApplyTask>;
  publishTask?: ReturnType<typeof createPublishTask>;
  baseBranch?: string;
}

export interface ControlServiceInput extends JsonObject {}

export type ControlServiceState =
  | { phase: "tick" }
  | { phase: "await_apply"; approvalId: string; candidate: JsonValue; childId: TaskId<unknown> }
  | { phase: "await_publish"; approvalId: string; candidate: JsonValue; childId: TaskId<unknown> };

export interface ControlServiceResult {
  stopped: boolean;
}

async function setMeta(db: SqliteDatabase, key: string, value: string, iso: string): Promise<void> {
  await db.run(
    `INSERT INTO mcness_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value,
    iso,
  );
}

interface ApprovedEnvelopeRow {
  id: string;
  payload: string;
}

async function nextApprovedEnvelope(db: SqliteDatabase): Promise<ApprovedEnvelopeRow | undefined> {
  return db.get<ApprovedEnvelopeRow>(
    `SELECT id, payload FROM mcness_approvals
     WHERE kind = 'envelope' AND status = 'approved'
     ORDER BY created_at LIMIT 1`,
  );
}

export function createControlServiceTask(deps: ControlServiceDeps) {
  return defineTask<ControlServiceInput, ControlServiceState, ControlServiceResult>({
    name: "mcness.control",
    version: 1,
    initial: () => ({ phase: "tick" }),
    phases: {
      tick: async (task, runtime, context) => {
        let stopMatched = false;
        await processSpool(deps.paths.controlDir, async (request) => {
          const result = await applyControlRequest(
            deps.db,
            request,
            { pid: deps.pid, token: deps.token },
            () => runtime.now(),
          );
          if (result === "stop") stopMatched = true;
        });
        const now = runtime.now();
        const iso = new Date(now).toISOString();
        const row = await deps.db.get<{ value: string }>(
          "SELECT value FROM mcness_meta WHERE key = ?",
          "daemon:ticks",
        );
        const previousTicks = Number.parseInt(row?.value ?? "0", 10);
        const ticks = (Number.isFinite(previousTicks) ? previousTicks : 0) + 1;
        await setMeta(deps.db, "daemon:pid", String(deps.pid), iso);
        await setMeta(deps.db, "daemon:heartbeat", iso, iso);
        await setMeta(deps.db, "daemon:ticks", String(ticks), iso);
        if (stopMatched) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: { stopped: true } } }),
            context,
          );
          deps.onStop();
          return;
        }

        const approved = await nextApprovedEnvelope(deps.db);
        if (approved && deps.applyTask && deps.publishTask && deps.root) {
          const parsed = parseEnvelopeApprovalPayload(approved.payload);
          if (!parsed || parsed.candidate.owner_approval_id !== approved.id) {
            await deps.db.run(
              "UPDATE mcness_approvals SET status = 'rejected', decided_at = ?, decision = ? WHERE id = ?",
              iso,
              "invalid envelope approval payload",
              approved.id,
            );
          } else {
            const candidateJson = proposalJsonToJsonValue(proposalToJson(parsed.candidate));
            await runtime.commit(
              async (tx) => {
                const childId = (await tx.createTask(
                  deps.applyTask!,
                  {
                    proposal: candidateJson,
                    gateDecision: {
                      passed: true,
                      reasons: ["owner-approved envelope change"],
                      before_score: 0,
                      after_score: 0,
                    },
                    root: deps.root!,
                    ...(deps.baseBranch ? { baseBranch: deps.baseBranch } : {}),
                  },
                  { ownership: { kind: "task", taskId: task.id } },
                )) as TaskId<unknown>;
                return {
                  status: "waiting" as const,
                  checkpoint: {
                    phase: "await_apply" as const,
                    approvalId: approved.id,
                    candidate: candidateJson,
                    childId,
                  },
                  on: [childId],
                  policy: "allSettled" as const,
                };
              },
              context,
            );
            return;
          }
        }

        if (deps.once) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: { stopped: false } } }),
            context,
          );
          return;
        }
        await runtime.sleepUntil(now + Math.max(1, deps.tickMs), { phase: "tick" }, context);
      },

      await_apply: async (task, runtime, context) => {
        const cp = task.state.checkpoint;
        const outcomes = await runtime.outcomes([cp.childId], context);
        const outcome = outcomes[0];
        const ok = outcome?.status === "completed";
        const result = ok ? (outcome.result as Record<string, unknown>) : undefined;
        if (ok && result?.applied === true && deps.publishTask && deps.root) {
          await runtime.commit(
            async (tx) => {
              const childId = (await tx.createTask(
                deps.publishTask!,
                {
                  proposal: cp.candidate,
                  gateDecision: {
                    passed: true,
                    reasons: ["owner-approved envelope change"],
                    before_score: 0,
                    after_score: 0,
                  },
                  root: deps.root!,
                  ...(deps.baseBranch ? { baseBranch: deps.baseBranch } : {}),
                },
                { ownership: { kind: "task", taskId: task.id } },
              )) as TaskId<unknown>;
              return {
                status: "waiting" as const,
                checkpoint: {
                  phase: "await_publish" as const,
                  approvalId: cp.approvalId,
                  candidate: cp.candidate,
                  childId,
                },
                on: [childId],
                policy: "allSettled" as const,
              };
            },
            context,
          );
          return;
        }
        if (deps.once) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: { stopped: false } } }),
            context,
          );
          return;
        }
        await runtime.sleepUntil(runtime.now() + Math.max(1, deps.tickMs), { phase: "tick" }, context);
      },

      await_publish: async (task, runtime, context) => {
        const cp = task.state.checkpoint;
        const outcomes = await runtime.outcomes([cp.childId], context);
        const outcome = outcomes[0];
        const ok = outcome?.status === "completed";
        const result = ok ? (outcome.result as Record<string, unknown>) : undefined;
        if (ok && result?.success === true) {
          await deps.db.run("UPDATE mcness_approvals SET status = 'applied' WHERE id = ?", cp.approvalId);
        }
        if (deps.once) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: { stopped: false } } }),
            context,
          );
          return;
        }
        await runtime.sleepUntil(runtime.now() + Math.max(1, deps.tickMs), { phase: "tick" }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "control aborted" } }),
        context,
      );
    },
  });
}
