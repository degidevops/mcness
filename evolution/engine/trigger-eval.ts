import { DEFAULTS } from "../ledger/core.ts";

export const DEFAULT_MIN_GAP_MINUTES = 10;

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
