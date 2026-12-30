import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface CycleLogEntry {
  ts: string;
  cycle_id: string;
  status: "completed" | "failed";
  proposals_generated: number;
  admitted_count: number;
  applied_count: number;
  rejected_count: number;
  deferred_count?: number;
  skipped_count?: number;
  rollback_occurred: boolean;
  tokens_used: number;
  wall_time_minutes: number;
  notes: string[];
}

export interface CycleHistoryState {
  cyclesToday: number;
  lastCycleTs?: string;
  tokensUsedThisWeek: number;
  patchesAppliedThisWeek: number;
}

export function getCycleLogPath(root: string = process.cwd()): string {
  return join(root, "evolution/reports/cycle-log.jsonl");
}

export function readCycleLog(root: string = process.cwd()): CycleLogEntry[] {
  const p = getCycleLogPath(root);
  if (!existsSync(p)) return [];
  const entries: CycleLogEntry[] = [];
  for (const line of readFileSync(p, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && typeof parsed.ts === "string") {
        entries.push(parsed as CycleLogEntry);
      }
    } catch {
      // skip corrupted lines
    }
  }
  return entries;
}

export function appendCycleLog(entry: CycleLogEntry, root: string = process.cwd()): void {
  const p = getCycleLogPath(root);
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify(entry) + "\n", "utf-8");
}

export function computeCycleHistoryState(
  root: string = process.cwd(),
  nowMs: number = Date.now()
): CycleHistoryState {
  const entries = readCycleLog(root);
  const today = new Date(nowMs).toDateString();
  const weekAgo = nowMs - 7 * 24 * 60 * 60 * 1000;

  let cyclesToday = 0;
  let lastCycleTs: string | undefined;
  let tokensUsedThisWeek = 0;

  for (const e of entries) {
    const tsMs = Date.parse(e.ts);
    if (Number.isFinite(tsMs)) {
      if (new Date(tsMs).toDateString() === today) cyclesToday++;
      if (tsMs >= weekAgo) tokensUsedThisWeek += Number.isFinite(e.tokens_used) ? e.tokens_used : 0;
      if (!lastCycleTs || tsMs > Date.parse(lastCycleTs)) lastCycleTs = e.ts;
    } else {
      lastCycleTs = e.ts;
    }
  }

  let patchesAppliedThisWeek = 0;
  const lkgPath = join(root, "evolution/reports/last-known-good.json");
  if (existsSync(lkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(lkgPath, "utf-8"));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.applied_at === "string") {
            const appliedMs = Date.parse(item.applied_at);
            if (Number.isFinite(appliedMs) && appliedMs >= weekAgo) patchesAppliedThisWeek++;
          }
        }
      }
    } catch {
      // corrupted registry treated as empty; apply/gate will surface errors when writing
    }
  }

  return { cyclesToday, lastCycleTs, tokensUsedThisWeek, patchesAppliedThisWeek };
}

export function readAppliedSignatures(root: string = process.cwd()): Set<string> {
  const signatures = new Set<string>();
  const lkgPath = join(root, "evolution/reports/last-known-good.json");
  if (!existsSync(lkgPath)) return signatures;
  try {
    const parsed = JSON.parse(readFileSync(lkgPath, "utf-8"));
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item.trigger_signature === "string") signatures.add(item.trigger_signature);
      }
    }
  } catch {
    // ignore corrupted registry here
  }
  return signatures;
}
