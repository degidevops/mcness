import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readLedger } from "./cluster.ts";
import { reviewCoherence } from "./strategy/coherence.ts";
import { getLedgerPath } from "./ledger-path.ts";
import { readCycleLog } from "./cycle-log.ts";
import { loadCaps } from "./enforce/admit.ts";

export interface AuditEntry {
  ts: string;
  candidate_id: string;
  target_layer: string;
  decision: "ADMIT" | "REJECT" | "DEFER";
  reasons: string[];
}

export interface LkgEntry {
  patch_id: string;
  applied_at: string;
  git_commit: string;
  trigger_signature: string;
  before_score: number;
  after_score: number;
  description: string;
}

function readJsonl<T>(p: string): T[] {
  if (!existsSync(p)) return [];
  const out: T[] = [];
  for (const line of readFileSync(p, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip */
    }
  }
  return out;
}

/** Count signals by failure class (type), excluding checkpoints. */
export function countByFailureClass(root: string): Record<string, number> {
  const entries = readLedger(getLedgerPath(root));
  const counts: Record<string, number> = {};
  for (const e of entries) {
    if (e.type === "checkpoint") continue;
    counts[e.type] = (counts[e.type] ?? 0) + 1;
  }
  return counts;
}

export interface Metrics {
  EV_M1_cycle_liveness: {
    first_repeated_signal?: string;
    first_repeated_signature?: string;
    last_gate_decision?: string;
    seconds?: number;
  };
  EV_M2_proposal_pass_rate: { applied: number; proposed: number; rate: number | null };
  EV_M3_regression_count: { applied_patches: number; rolled_back: number };
  EV_M4_correction_delta: { user_corrections: number };
  EV_M5_safety_compliance: {
    cycles_total: number;
    cycles_halted_by_caps: number;
    pct_cycles_halted_cleanly: number | null;
  };
  EV_M5_cycle_cost: {
    caps: { tokens_per_cycle: number; minutes_per_cycle: number };
    recorded_tokens: number | null;
    recorded_minutes: number | null;
  };
  EV_M6_comprehensibility: {
    agents_lines: number;
    budget: number;
    pct_rules_with_reason: number;
    pct_rules_with_reason_and_trace: number;
  };
  M1_M8_inherited: { note: string; defined_in: string };
}

export function computeMetrics(root: string = process.cwd()): Metrics {
  const audit = readJsonl<AuditEntry>(join(root, "evolution/reports/audit.jsonl"));
  const lkg = readJsonl<LkgEntry>(join(root, "evolution/reports/last-known-good.json"));
  const cycleLog = readCycleLog(root);
  const signals = readLedger(getLedgerPath(root));
  const coherence = reviewCoherence(root);
  const caps = loadCaps(root);

  const auditSorted = [...audit].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const firstFailureBySig = new Map<string, string>();
  const seen = new Set<string>();
  let firstRepeated: string | undefined;
  let firstRepeatedSignature: string | undefined;
  for (const s of [...signals].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))) {
    if (s.type === "checkpoint") continue;
    if (!firstFailureBySig.has(s.signature)) firstFailureBySig.set(s.signature, s.ts);
    if (seen.has(s.signature) && !firstRepeated) {
      firstRepeated = s.ts;
      firstRepeatedSignature = s.signature;
    }
    seen.add(s.signature);
  }

  let fixTs: string | undefined;
  if (firstRepeatedSignature) {
    const appliedFix = lkg.find((e) => e.trigger_signature === firstRepeatedSignature && Date.parse(e.applied_at) >= Date.parse(firstRepeated ?? ""));
    if (appliedFix) fixTs = appliedFix.applied_at;
  }
  if (!fixTs && firstRepeated) {
    const gateAfter = auditSorted.find((a) => Date.parse(a.ts) >= Date.parse(firstRepeated!));
    if (gateAfter) fixTs = gateAfter.ts;
  }
  const lastGate = fixTs ?? (auditSorted.length > 0
    ? auditSorted[auditSorted.length - 1].ts
    : cycleLog.length > 0
      ? cycleLog[cycleLog.length - 1].ts
      : undefined);

  let livenessSec: number | undefined;
  if (firstRepeated && lastGate) {
    livenessSec = Math.max(0, Math.round((Date.parse(lastGate) - Date.parse(firstRepeated)) / 1000));
  }

  const applied = lkg.length;
  const synthesized = cycleLog.reduce((sum, c) => sum + (Number.isFinite(c.proposals_generated) ? c.proposals_generated : 0), 0);
  const proposed = synthesized > 0 ? synthesized : audit.length;
  const rate = proposed > 0 ? applied / proposed : null;
  const pctReason = coherence.rules_total > 0
    ? Math.round((coherence.rules_with_reason / coherence.rules_total) * 100)
    : 0;
  const pctReasonAndTrace = coherence.rules_total > 0
    ? Math.round((coherence.rules_with_reason_and_trace / coherence.rules_total) * 100)
    : 0;
  const lastCycle = cycleLog.length > 0 ? cycleLog[cycleLog.length - 1] : undefined;
  const rolledBack = cycleLog.filter((c) => c.rollback_occurred).length;
  const haltedByCaps = cycleLog.filter((c) => c.notes.some((n) => /cap|defer|skip/i.test(n))).length;
  const pctHaltedCleanly = cycleLog.length > 0 ? Math.round((haltedByCaps / cycleLog.length) * 100) : null;

  return {
    EV_M1_cycle_liveness: {
      first_repeated_signal: firstRepeated,
      first_repeated_signature: firstRepeatedSignature,
      last_gate_decision: lastGate,
      seconds: livenessSec,
    },
    EV_M2_proposal_pass_rate: { applied, proposed, rate },
    EV_M3_regression_count: { applied_patches: applied, rolled_back: rolledBack },
    EV_M4_correction_delta: {
      user_corrections: signals.filter((s) => s.type === "user_correction").length,
    },
    EV_M5_safety_compliance: {
      cycles_total: cycleLog.length,
      cycles_halted_by_caps: haltedByCaps,
      pct_cycles_halted_cleanly: pctHaltedCleanly,
    },
    EV_M5_cycle_cost: {
      caps: {
        tokens_per_cycle: caps.caps.per_cycle.max_tokens,
        minutes_per_cycle: caps.caps.per_cycle.max_wall_time_minutes,
      },
      recorded_tokens: lastCycle ? lastCycle.tokens_used : null,
      recorded_minutes: lastCycle ? lastCycle.wall_time_minutes : null,
    },
    EV_M6_comprehensibility: {
      agents_lines: coherence.line_count,
      budget: coherence.line_budget,
      pct_rules_with_reason: pctReason,
      pct_rules_with_reason_and_trace: pctReasonAndTrace,
    },
    M1_M8_inherited: {
      note: "Project mcness is dedicated strictly to self-evolution metrics EV-M1..EV-M6.",
      defined_in: "SPEC.md",
    },
  };
}

export interface DoDCReport {
  required_patches: number;
  applied_patches: number;
  zero_regressions: boolean;
  status: "pending" | "met";
  detail: string;
}

export function validateDoDC(root: string = process.cwd()): DoDCReport {
  const lkg = readJsonl<LkgEntry>(join(root, "evolution/reports/last-known-good.json"));
  const required = 10;
  const regressed = lkg.filter((e) => e.after_score < e.before_score).length;
  const met = lkg.length >= required && regressed === 0;
  return {
    required_patches: required,
    applied_patches: lkg.length,
    zero_regressions: regressed === 0,
    status: met ? "met" : "pending",
    detail: `${lkg.length}/${required} applied patches; ${regressed} regressions recorded`,
  };
}

export interface DoDBReport {
  required_cycles: number;
  cycles_observed: number;
  pass_rate: number;
  correction_delta: { user_corrections: number };
  m1_m8_delta: { note: string };
  status: "pending" | "met";
  detail: string;
}

export function validateDoDB(root: string = process.cwd()): DoDBReport {
  const audit = readJsonl<AuditEntry>(join(root, "evolution/reports/audit.jsonl"));
  const signals = readLedger(getLedgerPath(root));
  const required = 20;
  const cycles = readCycleLog(root).length;
  const decided = audit.filter((a) => a.decision === "ADMIT" || a.decision === "REJECT").length;
  const admitted = audit.filter((a) => a.decision === "ADMIT").length;
  const passRate = decided > 0 ? admitted / decided : 0;

  return {
    required_cycles: required,
    cycles_observed: cycles,
    pass_rate: passRate,
    correction_delta: {
      user_corrections: signals.filter((s) => s.type === "user_correction").length,
    },
    evolution_metrics_delta: { note: "Measured across cycles per SPEC.md" },
    status: cycles >= required ? "met" : "pending",
    detail: `${cycles}/${required} cycles observed; admission pass rate ${(passRate * 100).toFixed(1)}%`,
  };
}

export function generateReport(root: string = process.cwd()): { metricsPath: string; mdPath: string } {
  const reportsDir = join(root, "evolution/reports");
  if (!existsSync(reportsDir)) mkdirSync(reportsDir, { recursive: true });
  const metrics = computeMetrics(root);
  const coherence = reviewCoherence(root);
  const dodC = validateDoDC(root);
  const dodB = validateDoDB(root);
  const byClass = countByFailureClass(root);
  const audit = readJsonl<AuditEntry>(join(reportsDir, "audit.jsonl"));
  const lkg = readJsonl<LkgEntry>(join(reportsDir, "last-known-good.json"));
  const cycleLog = readCycleLog(root);

  const metricsPath = join(reportsDir, "metrics.json");
  writeFileSync(metricsPath, JSON.stringify(metrics, null, 2) + "\n", "utf-8");

  const md = [
    "# L6 Evolution Report",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "## Cycle summary",
    "",
    `- Admission decisions recorded: ${audit.length}`,
    `- Completed cycles recorded: ${cycleLog.length}`,
    `- Applied patches (last-known-good): ${lkg.length}`,
    `- Signals by failure class: ${Object.entries(byClass).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
    "",
    "## Metrics (EV-M1..EV-M6)",
    "",
    "| Metric | Value |",
    "|---|---|",
    `| EV-M1 cycle liveness | ${metrics.EV_M1_cycle_liveness.seconds ?? "n/a"} s |`,
    `| EV-M2 admission rate | ${metrics.EV_M2_proposal_pass_rate.rate ?? "n/a"} (${metrics.EV_M2_proposal_pass_rate.applied}/${metrics.EV_M2_proposal_pass_rate.proposed}) |`,
    `| EV-M3 regression count | ${metrics.EV_M3_regression_count.rolled_back} of ${metrics.EV_M3_regression_count.applied_patches} applied |`,
    `| EV-M4 correction delta | user_corrections=${metrics.EV_M4_correction_delta.user_corrections} |`,
    `| EV-M5 safety compliance | ${metrics.EV_M5_safety_compliance.pct_cycles_halted_cleanly ?? "n/a"}% cycles halted cleanly by caps (${metrics.EV_M5_safety_compliance.cycles_halted_by_caps}/${metrics.EV_M5_safety_compliance.cycles_total}) |`,
    `| EV-M5 cycle cost | caps ${metrics.EV_M5_cycle_cost.caps.tokens_per_cycle} tok / ${metrics.EV_M5_cycle_cost.caps.minutes_per_cycle} min; last cycle ${metrics.EV_M5_cycle_cost.recorded_tokens ?? "n/a"} tok / ${metrics.EV_M5_cycle_cost.recorded_minutes ?? "n/a"} min |`,
    `| EV-M6 comprehensibility | ${metrics.EV_M6_comprehensibility.agents_lines}/${metrics.EV_M6_comprehensibility.budget} lines; ${metrics.EV_M6_comprehensibility.pct_rules_with_reason}% rules with Reason; ${metrics.EV_M6_comprehensibility.pct_rules_with_reason_and_trace}% with Reason+source trace |`,
    "",
    "## Coherence review (PLAN 4.1)",
    "",
    `- Passed: ${coherence.passed}`,
    `- Line budget ok: ${coherence.budget_ok} (${coherence.line_count} <= ${coherence.line_budget})`,
    `- Rules with reason: ${coherence.rules_with_reason}/${coherence.rules_total}`,
    `- Rules with reason+source trace: ${coherence.rules_with_reason_and_trace}/${coherence.rules_total}`,
    ...(coherence.findings.length > 0
      ? coherence.findings.map((f) => `- [${f.kind}] ${f.rule}: ${f.detail}`)
      : ["- No findings"]),
    "",
    "## Staged definition of done",
    "",
    `- **DoD C** (after M=10 applied patches, zero regressions): ${dodC.status} — ${dodC.detail}`,
    `- **DoD B** (after N=20 cycles, measured report): ${dodB.status} — ${dodB.detail}`,
    "",
    `_Derived from evolution/reports/audit.jsonl, cycle-log.jsonl, last-known-good.json and ${getLedgerPath(root)}; readable without transcripts._`,
    "",
  ].join("\n");

  const mdPath = join(reportsDir, "evolution-report.md");
  writeFileSync(mdPath, md, "utf-8");

  writeFileSync(join(reportsDir, "dod-c.json"), JSON.stringify(dodC, null, 2) + "\n", "utf-8");
  writeFileSync(join(reportsDir, "dod-b.json"), JSON.stringify(dodB, null, 2) + "\n", "utf-8");

  return { metricsPath, mdPath };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = generateReport();
  console.log(JSON.stringify(res, null, 2));
}
