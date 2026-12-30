import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";

export type MacroState =
  | "IDLE"
  | "READING_LEDGER"
  | "EVALUATING_BASELINE"
  | "RECOVERING"
  | "PROCESSING_QUEUE"
  | "FINALIZING"
  | "CRASH_RECOVERED";

export type MicroState =
  | "NONE"
  | "SYNTHESIZING"
  | "ADMITTING"
  | "RUNTIME_VERIFYING"
  | "GATING"
  | "APPLYING"
  | "DEPLOYING"
  | "COMPLETED"
  | "REJECTED"
  | "DEFERRED";

export interface StateSnapshot {
  macro_state: MacroState;
  micro_state: MicroState;
  current_candidate_id?: string;
  started_at: string;
  updated_at: string;
  pid: number;
  details?: string;
}

export const STATE_FILE_NAME = "cycle-state.json";

export function getStateFilePath(root: string = process.cwd()): string {
  return join(root, "evolution", "reports", STATE_FILE_NAME);
}

export function readStateSnapshot(root: string = process.cwd()): StateSnapshot {
  const filePath = getStateFilePath(root);
  if (!existsSync(filePath)) {
    return {
      macro_state: "IDLE",
      micro_state: "NONE",
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      pid: process.pid,
    };
  }

  try {
    const raw = readFileSync(filePath, "utf8");
    return JSON.parse(raw) as StateSnapshot;
  } catch {
    return {
      macro_state: "IDLE",
      micro_state: "NONE",
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      pid: process.pid,
    };
  }
}

export function writeStateSnapshot(
  snapshot: Partial<StateSnapshot> & { macro_state: MacroState },
  root: string = process.cwd()
): StateSnapshot {
  const current = readStateSnapshot(root);
  const now = new Date().toISOString();

  const fullSnapshot: StateSnapshot = {
    macro_state: snapshot.macro_state,
    micro_state: snapshot.micro_state ?? (snapshot.macro_state === "IDLE" ? "NONE" : current.micro_state),
    current_candidate_id:
      snapshot.macro_state === "IDLE"
        ? snapshot.current_candidate_id
        : snapshot.current_candidate_id ?? current.current_candidate_id,
    started_at: snapshot.started_at ?? current.started_at,
    updated_at: now,
    pid: snapshot.pid ?? process.pid,
    details: snapshot.details ?? current.details,
  };

  const filePath = getStateFilePath(root);
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(filePath, JSON.stringify(fullSnapshot, null, 2), "utf8");

  return fullSnapshot;
}

export function recoverFromCrashIfNeeded(root: string = process.cwd()): { recovered: boolean; note?: string } {
  const snapshot = readStateSnapshot(root);
  if (snapshot.macro_state === "IDLE") {
    return { recovered: false };
  }

  let isAlive = false;
  try {
    process.kill(snapshot.pid, 0);
    isAlive = true;
  } catch {
    isAlive = false;
  }

  if (isAlive) {
    return { recovered: false };
  }

  const note = `Crash recovery executed: Previous cycle died in state ${snapshot.macro_state}:${snapshot.micro_state} (PID ${snapshot.pid}). Working tree preserved for inspection.`;

  writeStateSnapshot(
    {
      macro_state: "IDLE",
      micro_state: "NONE",
      current_candidate_id: undefined,
      details: note,
    },
    root
  );

  return { recovered: true, note };
}
