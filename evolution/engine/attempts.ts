import {
  DEFAULT_REJECTED_BACKOFF_MS,
  MAX_REJECTED_BACKOFF_MS,
  hashEvidenceTokens,
  isClusterAttemptBlocked,
  type ClusterAttemptMap,
  type ClusterAttemptOutcome,
  type ClusterAttemptRecord,
} from "../builder/cluster-attempts.ts";

export { isClusterAttemptBlocked, hashEvidenceTokens };
export type { ClusterAttemptMap, ClusterAttemptOutcome, ClusterAttemptRecord };

export function recordClusterAttemptInMap(
  attempts: ClusterAttemptMap,
  signature: string,
  outcome: ClusterAttemptOutcome,
  evidenceTokens: string[],
  nowMs: number = Date.now(),
  baseBackoffMs: number = DEFAULT_REJECTED_BACKOFF_MS,
): ClusterAttemptMap {
  const next: ClusterAttemptMap = { ...attempts };
  const evidenceHash = hashEvidenceTokens(evidenceTokens);
  const previous = next[signature];
  const sameEvidence = previous?.evidence_hash === evidenceHash;
  const attemptsCount = sameEvidence ? previous.attempts + 1 : 1;
  const backoffMs = Math.min(baseBackoffMs * attemptsCount, MAX_REJECTED_BACKOFF_MS);
  next[signature] = {
    outcome,
    attempts: attemptsCount,
    last_attempt_at: new Date(nowMs).toISOString(),
    next_retry_at: new Date(nowMs + backoffMs).toISOString(),
    evidence_hash: evidenceHash,
  };
  return next;
}
