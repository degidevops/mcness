import { readFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CandidateProposal } from "../strategy/propose.ts";
import { normalizeSafeRelativePath } from "../path-safety.ts";

export interface AdmissionAuditEntry {
  ts: string;
  candidate_id: string;
  target_layer: string;
  decision: "ADMIT" | "REJECT" | "DEFER";
  reasons: string[];
}

export interface CapsConfig {
  caps: {
    per_cycle: {
      max_tokens: number;
      max_wall_time_minutes: number;
      max_candidate_patches: number;
      min_gap_minutes: number;
    };
    daily: {
      max_cycles: number;
    };
    weekly: {
      max_tokens: number;
      max_applied_patches: number;
    };
  };
}

export interface CycleAdmissionState {
  patchesAttemptedThisCycle: number;
  patchesAppliedThisWeek: number;
  tokensUsedThisCycle?: number;
  tokensUsedThisWeek?: number;
  wallTimeMinutes?: number;
  cyclesToday?: number;
  lastCycleTs?: string;
  nowMs?: number;
}

function parseCapsSection(raw: string, section: string): Record<string, number> {
  const lines = raw.split(/\r?\n/);
  const result: Record<string, number> = {};
  let inSection = false;
  for (const line of lines) {
    const header = /^(\s*)caps:\s*$/.exec(line);
    if (header) continue;
    const sec = /^  ([a-z_]+):\s*$/.exec(line);
    if (sec) {
      inSection = sec[1] === section;
      continue;
    }
    if (!inSection) continue;
    const kv = /^    ([a-z_]+):\s*(\d+)\s*$/.exec(line);
    if (kv) result[kv[1]] = parseInt(kv[2], 10);
  }
  return result;
}

export function loadCaps(root: string = process.cwd()): CapsConfig {
  const p = join(root, "evolution/constitution/caps.yaml");
  if (!existsSync(p)) {
    return {
      caps: {
        per_cycle: { max_tokens: 500000, max_wall_time_minutes: 30, max_candidate_patches: 100, min_gap_minutes: 10 },
        daily: { max_cycles: 1000 },
        weekly: { max_tokens: 10000000, max_applied_patches: 1000 },
      },
    };
  }
  const raw = readFileSync(p, "utf-8");
  const perCycle = parseCapsSection(raw, "per_cycle");
  const daily = parseCapsSection(raw, "daily");
  const weekly = parseCapsSection(raw, "weekly");
  return {
    caps: {
      per_cycle: {
        max_tokens: perCycle.max_tokens ?? 500000,
        max_wall_time_minutes: perCycle.max_wall_time_minutes ?? 30,
        max_candidate_patches: perCycle.max_candidate_patches ?? 100,
        min_gap_minutes: perCycle.min_gap_minutes ?? 10,
      },
      daily: {
        max_cycles: daily.max_cycles ?? 1000,
      },
      weekly: {
        max_tokens: weekly.max_tokens ?? 10000000,
        max_applied_patches: weekly.max_applied_patches ?? 1000,
      },
    },
  };
}

export function validateCandidatePolicy(candidate: CandidateProposal): string[] {
  const reasons: string[] = [];
  if (!candidate || typeof candidate !== "object") {
    return ["Candidate proposal is not an object"];
  }
  if (typeof candidate.id !== "string" || candidate.id.trim().length === 0) {
    reasons.push("Candidate proposal is missing a valid id");
  }
  if (!Array.isArray(candidate.changes) || candidate.changes.length === 0) {
    reasons.push("Candidate proposal contains no file changes");
    return reasons;
  }
  if (candidate.target_layer === "L1") {
    reasons.push("Agent/builder is constitutionally forbidden from mutating Layer 1 (L1 is owner-only)");
  }
  const ownerApprovalId =
    typeof candidate.owner_approval_id === "string" && candidate.owner_approval_id.trim().length > 0
      ? candidate.owner_approval_id.trim()
      : null;
  for (const ch of candidate.changes) {
    const safePath = normalizeSafeRelativePath(ch?.path);
    if (!safePath) {
      reasons.push(`Unsafe or invalid change path: ${String(ch?.path)}`);
      continue;
    }
    if (safePath.split("/").includes(".git")) {
      reasons.push(`Direct modification of git metadata is forbidden: ${safePath}`);
    }
    const ownerApprovedCaps = safePath === "evolution/constitution/caps.yaml" && ownerApprovalId !== null;
    if (safePath.startsWith("evolution/builder/enforce/")) {
      reasons.push(`Direct modification of constitutional/enforcement file is forbidden: ${safePath}`);
    } else if (safePath.startsWith("evolution/constitution/") && !ownerApprovedCaps) {
      reasons.push(`Direct modification of constitutional/enforcement file is forbidden: ${safePath}`);
    }
    if (safePath === "evolution/routing.json" && ownerApprovalId === null) {
      reasons.push("Routing changes require an owner approval id");
    }
    if (safePath.startsWith("evolution/bench/") && ch.action !== "create") {
      reasons.push(`Layer 2 (bench) is add-only: modification or deletion forbidden on ${safePath}`);
    }
    if (candidate.target_layer === "L3" && safePath.startsWith("evolution/bench/")) {
      reasons.push(`L3 candidate declared changes inside L2 path: ${safePath}`);
    }
    if (!["modify", "create", "delete"].includes(ch.action)) {
      reasons.push(`Unsupported change action for ${safePath}: ${String(ch.action)}`);
    }
    if ((ch.action === "modify" || ch.action === "create") && typeof ch.content !== "string") {
      reasons.push(`Missing file content for ${ch.action} of ${safePath}`);
    }
  }
  return reasons;
}

function appendAudit(root: string, entry: AdmissionAuditEntry): void {
  try {
    const auditDir = join(root, "evolution/reports");
    if (!existsSync(auditDir)) mkdirSync(auditDir, { recursive: true });
    appendFileSync(join(auditDir, "audit.jsonl"), JSON.stringify(entry) + "\n", "utf-8");
  } catch {
    // Audit failure is non-fatal for the admission decision
  }
}

export function admitCandidate(
  candidate: CandidateProposal,
  cycleState: CycleAdmissionState,
  root: string = process.cwd(),
  options: { dryRun?: boolean } = {}
): { admitted: boolean; deferred?: boolean; reasons: string[] } {
  const persistAudit = options.dryRun !== true;
  const nowMs = cycleState.nowMs ?? Date.now();
  const policyReasons = validateCandidatePolicy(candidate);
  if (policyReasons.length > 0) {
    if (persistAudit) {
      appendAudit(root, {
        ts: new Date(nowMs).toISOString(),
        candidate_id: candidate?.id ?? "unknown",
        target_layer: candidate?.target_layer ?? "unknown",
        decision: "REJECT",
        reasons: policyReasons,
      });
    }
    return { admitted: false, reasons: policyReasons };
  }

  const caps = loadCaps(root);
  const deferReasons: string[] = [];

  if (cycleState.patchesAttemptedThisCycle >= caps.caps.per_cycle.max_candidate_patches) {
    deferReasons.push(`Batch capacity reached (${cycleState.patchesAttemptedThisCycle} >= ${caps.caps.per_cycle.max_candidate_patches}): deferred to next batch cycle`);
  }
  if (cycleState.patchesAppliedThisWeek >= caps.caps.weekly.max_applied_patches) {
    deferReasons.push(`Weekly patch cap exceeded (${cycleState.patchesAppliedThisWeek} >= ${caps.caps.weekly.max_applied_patches}): deferred to next week`);
  }
  if ((cycleState.tokensUsedThisCycle ?? 0) >= caps.caps.per_cycle.max_tokens) {
    deferReasons.push(`Per-cycle token cap exceeded (${cycleState.tokensUsedThisCycle} >= ${caps.caps.per_cycle.max_tokens}): deferred to next cycle`);
  }
  if ((cycleState.tokensUsedThisWeek ?? 0) >= caps.caps.weekly.max_tokens) {
    deferReasons.push(`Weekly token cap exceeded (${cycleState.tokensUsedThisWeek} >= ${caps.caps.weekly.max_tokens}): deferred to next week`);
  }
  if ((cycleState.wallTimeMinutes ?? 0) >= caps.caps.per_cycle.max_wall_time_minutes) {
    deferReasons.push(`Per-cycle wall time cap exceeded (${cycleState.wallTimeMinutes} >= ${caps.caps.per_cycle.max_wall_time_minutes} minutes): deferred to next cycle`);
  }
  if ((cycleState.cyclesToday ?? 0) >= caps.caps.daily.max_cycles) {
    deferReasons.push(`Daily cycle cap exceeded (${cycleState.cyclesToday} >= ${caps.caps.daily.max_cycles}): deferred to next day`);
  }
  if (cycleState.lastCycleTs) {
    const elapsedMinutes = (nowMs - Date.parse(cycleState.lastCycleTs)) / 60000;
    if (Number.isFinite(elapsedMinutes) && elapsedMinutes < caps.caps.per_cycle.min_gap_minutes) {
      deferReasons.push(`Minimum cycle gap not met (${elapsedMinutes.toFixed(1)} < ${caps.caps.per_cycle.min_gap_minutes} minutes): deferred to next cycle`);
    }
  }

  if (deferReasons.length > 0) {
    if (persistAudit) {
      appendAudit(root, {
        ts: new Date(nowMs).toISOString(),
        candidate_id: candidate.id,
        target_layer: candidate.target_layer,
        decision: "DEFER",
        reasons: deferReasons,
      });
    }
    return { admitted: false, deferred: true, reasons: deferReasons };
  }

  if (persistAudit) {
    appendAudit(root, {
      ts: new Date(nowMs).toISOString(),
      candidate_id: candidate.id,
      target_layer: candidate.target_layer,
      decision: "ADMIT",
      reasons: ["Constitutional invariants satisfied"],
    });
  }

  return { admitted: true, reasons: [] };
}
