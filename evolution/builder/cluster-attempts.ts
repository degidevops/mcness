import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type ClusterAttemptOutcome =
  | "no_proposal"
  | "synthesis_error"
  | "quality_rejected"
  | "admission_rejected"
  | "gate_rejected"
  | "smoke_rejected"
  | "apply_failed"
  | "publish_failed"
  | "deploy_failed"
  | "timeout";

export interface ClusterAttemptRecord {
  outcome: ClusterAttemptOutcome;
  attempts: number;
  last_attempt_at: string;
  next_retry_at: string;
  evidence_hash: string;
}

export type ClusterAttemptMap = Record<string, ClusterAttemptRecord>;

export const DEFAULT_REJECTED_BACKOFF_MS = 6 * 60 * 60 * 1000;
export const MAX_REJECTED_BACKOFF_MS = 24 * 60 * 60 * 1000;

export function getClusterAttemptsPath(root: string = process.cwd()): string {
  return join(root, "evolution", "reports", "cluster-attempts.json");
}

export function hashEvidenceTokens(tokens: string[]): string {
  return createHash("sha256").update(tokens.join("\u0000")).digest("hex").slice(0, 16);
}

export function readClusterAttempts(root: string = process.cwd()): ClusterAttemptMap {
  const p = getClusterAttemptsPath(root);
  if (!existsSync(p)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(p, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as ClusterAttemptMap;
  } catch {
    return {};
  }
}

export function isClusterAttemptBlocked(
  record: ClusterAttemptRecord | undefined,
  evidenceHash: string,
  nowMs: number = Date.now(),
): boolean {
  if (!record) return false;
  if (record.evidence_hash !== evidenceHash) return false;
  const retryAt = Date.parse(record.next_retry_at);
  return Number.isFinite(retryAt) && retryAt > nowMs;
}

export function recordClusterAttempt(
  root: string,
  signature: string,
  outcome: ClusterAttemptOutcome,
  evidenceTokens: string[],
  nowMs: number = Date.now(),
  baseBackoffMs: number = DEFAULT_REJECTED_BACKOFF_MS,
): ClusterAttemptRecord | null {
  try {
    const attempts = readClusterAttempts(root);
    const evidenceHash = hashEvidenceTokens(evidenceTokens);
    const previous = attempts[signature];
    const sameEvidence = previous?.evidence_hash === evidenceHash;
    const attemptsCount = sameEvidence ? previous.attempts + 1 : 1;
    const backoffMs = Math.min(baseBackoffMs * attemptsCount, MAX_REJECTED_BACKOFF_MS);
    const record: ClusterAttemptRecord = {
      outcome,
      attempts: attemptsCount,
      last_attempt_at: new Date(nowMs).toISOString(),
      next_retry_at: new Date(nowMs + backoffMs).toISOString(),
      evidence_hash: evidenceHash,
    };
    attempts[signature] = record;
    const p = getClusterAttemptsPath(root);
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(attempts, null, 2) + "\n", "utf8");
    renameSync(tmp, p);
    return record;
  } catch {
    return null;
  }
}
