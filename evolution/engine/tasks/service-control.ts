import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { processSpool, type SpoolRequest } from "../spool.ts";
import type { EnginePaths } from "../storage.ts";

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
}

export interface ControlServiceInput extends JsonObject {}

export interface ControlServiceState {
  phase: "tick";
}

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

export function createControlServiceTask(deps: ControlServiceDeps) {
  return defineTask<ControlServiceInput, ControlServiceState, ControlServiceResult>({
    name: "mcness.control",
    version: 1,
    initial: () => ({ phase: "tick" }),
    phases: {
      tick: async (_task, runtime, context) => {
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
        if (stopMatched || deps.once) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: { stopped: stopMatched } } }),
            context,
          );
          if (stopMatched) deps.onStop();
          return;
        }
        await runtime.sleepUntil(now + Math.max(1, deps.tickMs), { phase: "tick" }, context);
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
