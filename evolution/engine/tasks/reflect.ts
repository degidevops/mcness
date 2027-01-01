import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import { ReflectStateDoc, readReflectStateDoc, toJsonValue } from "../docs.ts";
import type { SessionAdapter } from "../../core/adapters/contract.ts";
import {
  appendSignalsToLedger,
  findSessionFiles,
  getSessionsRoot,
  reflectSessionFile,
  type ReflectCursor,
  type ReflectState,
} from "../../builder/reflect.ts";

export interface ReflectTaskDeps {
  ledgerPath: string;
  root?: string;
  sessionsDir?: string;
  swarmTeamsDir?: string;
  sessions?: SessionAdapter;
}

export interface ReflectTaskInput extends JsonObject {}

export interface ReflectTaskState {
  phase: "run";
}

export interface ReflectTaskResult {
  scannedFiles: number;
  signalsEmitted: number;
  assistantTurns: number;
}

export function createReflectTask(deps: ReflectTaskDeps) {
  return defineTask<ReflectTaskInput, ReflectTaskState, ReflectTaskResult>({
    name: "mcness.reflect",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (_task, runtime, context) => {
        try {
          const snapshot = await runtime.snapshot(ReflectStateDoc, context);
          const stored = readReflectStateDoc(snapshot);
          const state: ReflectState = {
            sessions: { ...stored.sessions },
            lastRunTs: stored.lastRunTs,
          };
          const seenFiles = new Set<string>();
          const sessionFiles: string[] = [];
          const addFile = (file: string): void => {
            if (seenFiles.has(file)) return;
            seenFiles.add(file);
            sessionFiles.push(file);
          };
          if (deps.sessions) {
            for (const file of deps.sessions.listSessionFiles()) addFile(file);
          } else {
            const dir = deps.sessionsDir ?? getSessionsRoot();
            for (const file of findSessionFiles(dir)) addFile(file);
            const swarmRoot =
              deps.swarmTeamsDir ??
              (deps.sessionsDir ? undefined : join(deps.root ?? process.cwd(), ".pi", "swarm", "teams"));
            if (swarmRoot && existsSync(swarmRoot)) {
              for (const file of findSessionFiles(swarmRoot)) addFile(file);
            }
          }

          let totalSignals = 0;
          let assistantTurns = 0;
          for (const file of sessionFiles) {
            const cursor: ReflectCursor = state.sessions[file] || { offset: 0 };
            const { signals, newCursor } = reflectSessionFile(file, cursor);
            assistantTurns += (newCursor.pendingTurns ?? 0) - (cursor.pendingTurns ?? 0);
            state.sessions[file] = newCursor;
            if (signals.length > 0) {
              appendSignalsToLedger(signals, deps.ledgerPath);
              totalSignals += signals.length;
            }
          }
          for (const knownFile of Object.keys(state.sessions)) {
            if (!existsSync(knownFile)) delete state.sessions[knownFile];
          }
          state.lastRunTs = new Date(runtime.now()).toISOString();

          const result: ReflectTaskResult = {
            scannedFiles: sessionFiles.length,
            signalsEmitted: totalSignals,
            assistantTurns,
          };
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(ReflectStateDoc);
            doc.sessions = toJsonValue(state.sessions);
            doc.lastRunTs = state.lastRunTs;
            return { status: "terminal", outcome: { status: "completed", result } };
          }, context);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
            context,
          );
        }
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "reflect aborted" } }),
        context,
      );
    },
  });
}
