/**
 * Watcher core logic (L3, out-of-band trigger).
 * Pure trigger evaluation and pidfile lock helpers; no daemon side effects here.
 *
 * Trigger model: the out-of-band reflector scans Pi session transcripts and
 * tracks pending assistant turns per session. A cycle is due when pending
 * turns reach the turn threshold, an active session goes idle past the idle
 * window, or the fallback interval elapses after activity — all gated by the
 * anti-storm min-gap. Caps remain the hard stop (admit.ts).
 */

import { existsSync, readFileSync, unlinkSync, openSync, writeSync, closeSync } from "node:fs";
import { DEFAULTS } from "../ledger/core.ts";

export const DEFAULT_MIN_GAP_MINUTES = 10;

export interface WatchState {
  lastCycleTs: string | null;
  deferredCount?: number;
}

export interface SessionTriggerState {
  pendingTurns?: number;
  lastActivityTs?: string;
}

export interface TriggerOptions {
  minGapMs?: number;
  idleMs?: number;
  turnsThreshold?: number;
  fallbackMs?: number;
  backlogCount?: number;
}

export interface TriggerEvaluation {
  due: boolean;
  reasons: string[];
}

export function evaluateTriggers(
  sessions: Record<string, SessionTriggerState>,
  lastCycleTs: string | null,
  nowMs: number,
  options: TriggerOptions = {},
): TriggerEvaluation {
  const minGapMs = options.minGapMs ?? DEFAULT_MIN_GAP_MINUTES * 60 * 1000;
  const idleMs = options.idleMs ?? DEFAULTS.idleMinutes * 60 * 1000;
  const turnsThreshold = options.turnsThreshold ?? DEFAULTS.turnThreshold;
  const fallbackMs = options.fallbackMs ?? DEFAULTS.fallbackHours * 60 * 60 * 1000;

  if (lastCycleTs) {
    const last = Date.parse(lastCycleTs);
    if (Number.isFinite(last) && nowMs - last < minGapMs) {
      return { due: false, reasons: [] };
    }
  }

  const reasons: string[] = [];
  let totalPending = 0;
  for (const [sessionId, session] of Object.entries(sessions)) {
    const pending = Math.max(0, Math.trunc(session.pendingTurns ?? 0));
    if (pending <= 0) continue;
    totalPending += pending;
    const activityMs = Date.parse(session.lastActivityTs ?? "");
    if (Number.isFinite(activityMs) && nowMs - activityMs >= idleMs) {
      reasons.push(`idle:${sessionId}:${pending}`);
    }
  }

  if (totalPending >= turnsThreshold) {
    reasons.push(`turns:${totalPending}`);
  }

  const lastCycleMs = lastCycleTs ? Date.parse(lastCycleTs) : NaN;
  if (totalPending > 0 && Number.isFinite(lastCycleMs) && nowMs - lastCycleMs >= fallbackMs) {
    reasons.push(`fallback:${Math.round((nowMs - lastCycleMs) / 60000)}m`);
  }

  const backlogCount = Math.max(0, Math.trunc(options.backlogCount ?? 0));
  if (backlogCount > 0) {
    reasons.push(`backlog:${backlogCount}`);
  }

  return { due: reasons.length > 0, reasons };
}

export function summarizeTriggerReasons(reasons: string[], max = 5): string {
  if (reasons.length <= max) return reasons.join(", ");
  return `${reasons.slice(0, max).join(", ")} (+${reasons.length - max} more)`;
}

export function acquireLock(
  lockPath: string,
  pid: number = process.pid,
  killImpl: (pid: number, sig: number) => unknown = process.kill.bind(process),
): boolean {
  if (existsSync(lockPath)) {
    try {
      const oldPid = parseInt(readFileSync(lockPath).toString().trim(), 10);
      if (Number.isFinite(oldPid)) {
        try {
          killImpl(oldPid, 0);
          return false;
        } catch {
          /* holder dead → steal */
        }
      }
    } catch {
      /* unreadable → steal */
    }
  }
  try {
    unlinkSync(lockPath);
  } catch {
    /* nothing to remove */
  }
  try {
    const fd = openSync(lockPath, "wx");
    writeSync(fd, Buffer.from(String(pid)));
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(lockPath: string, pid: number = process.pid): boolean {
  try {
    if (!existsSync(lockPath)) return false;
    const owner = parseInt(readFileSync(lockPath).toString().trim(), 10);
    if (owner !== pid) return false;
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}
