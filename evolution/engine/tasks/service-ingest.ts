import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { ingestLedger } from "../ingest.ts";
import type { EnginePaths } from "../storage.ts";

export interface IngestServiceDeps {
  db: SqliteDatabase;
  paths: EnginePaths;
  tickMs: number;
  once?: boolean;
}

export interface IngestServiceInput extends JsonObject {}

export interface IngestServiceState {
  phase: "tick";
}

export interface IngestServiceResult {
  ticked: true;
}

export function createIngestServiceTask(deps: IngestServiceDeps) {
  return defineTask<IngestServiceInput, IngestServiceState, IngestServiceResult>({
    name: "mcness.ingest",
    version: 1,
    initial: () => ({ phase: "tick" }),
    phases: {
      tick: async (_task, runtime, context) => {
        await ingestLedger(deps.db, deps.paths.ledgerPath, () => runtime.now());
        if (deps.once) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: { ticked: true } } }),
            context,
          );
          return;
        }
        const until = runtime.now() + Math.max(1, deps.tickMs);
        await runtime.sleepUntil(until, { phase: "tick" }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "ingest aborted" } }),
        context,
      );
    },
  });
}
