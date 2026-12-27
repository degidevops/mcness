import { readLedger, clusterSignals } from "./cluster.ts";
import { getLedgerPath } from "./ledger-path.ts";
import { synthesizeProposal } from "./strategy/propose.ts";
import type { ProposalSynthesizer } from "./strategy/synthesizer-interface.ts";
import { admitCandidate } from "./enforce/admit.ts";
import { evaluateGate, type GateDecision } from "./enforce/gate.ts";
import { evaluateInIsolatedWorktree } from "./enforce/worktree-gate.ts";
import { runBench } from "./run-bench.ts";
import { applyPatchCommit } from "./enforce/apply.ts";
import { executeRollback } from "./enforce/rollback.ts";
import { deployCandidate } from "./enforce/deploy.ts";
import { writeStateSnapshot, recoverFromCrashIfNeeded } from "./statechart.ts";

export interface CycleReport {
  timestamp: string;
  clusters_found: number;
  qualifying_clusters: number;
  proposals_generated: number;
  admitted_count: number;
  applied_count: number;
  rejected_count: number;
  rollback_occurred: boolean;
  notes: string[];
}

export interface CycleOptions {
  dryRun?: boolean;
  root?: string;
  synthesizer?: ProposalSynthesizer;
  useIsolatedWorktree?: boolean;
}

export async function runEvolutionCycle(options: CycleOptions = {}): Promise<CycleReport> {
  const root = options.root ?? process.cwd();
  const notes: string[] = [];

  // 0. Crash Recovery check before cycle starts
  const recovery = recoverFromCrashIfNeeded(root);
  if (recovery.recovered && recovery.note) {
    notes.push(recovery.note);
  }

  writeStateSnapshot({ macro_state: "READING_LEDGER", micro_state: "NONE" }, root);

  // Default to HeadlessPiSynthesizer if no custom synthesizer was provided
  let synthesizer = options.synthesizer;
  if (!synthesizer) {
    try {
      const { HeadlessPiSynthesizer } = await import("./strategy/propose-llm.ts");
      synthesizer = new HeadlessPiSynthesizer();
    } catch {
      /* fallback to heuristic */
    }
  }

  // 1. Read ledger & cluster
  const entries = readLedger(getLedgerPath(root));
  const clusters = clusterSignals(entries, 2);
  const qualifying = clusters.filter((c) => c.qualifies_for_patch);

  notes.push(`Found ${clusters.length} clusters (${qualifying.length} qualify for patch).`);

  let proposalsGenerated = 0;
  let admittedCount = 0;
  let appliedCount = 0;
  let rejectedCount = 0;
  let rollbackOccurred = false;

  // 2. Baseline check before attempting patches
  writeStateSnapshot({ macro_state: "EVALUATING_BASELINE", micro_state: "NONE" }, root);
  const baseline = await runBench("HEAD");
  if (baseline.pass_rate < 1.0) {
    writeStateSnapshot({ macro_state: "RECOVERING", micro_state: "NONE" }, root);
    notes.push(`Current harness has regressions (pass_rate ${baseline.pass_rate} < 1.0). Checking if rollback is needed.`);
    const rb = executeRollback("Active rule set regressed benchmark", root);
    if (rb.rolled_back) {
      rollbackOccurred = true;
      notes.push(`Automatic rollback executed for patch ${rb.reverted_patch_id}: commit ${rb.target_commit}`);
    }
  }

  writeStateSnapshot({ macro_state: "PROCESSING_QUEUE", micro_state: "NONE" }, root);

  // 3. Process qualifying clusters
  for (const cluster of qualifying) {
    writeStateSnapshot(
      { macro_state: "PROCESSING_QUEUE", micro_state: "SYNTHESIZING", details: `Synthesizing proposal for ${cluster.signature}` },
      root
    );
    const proposal = synthesizer ? await synthesizer.synthesize(cluster) : synthesizeProposal(cluster);
    if (!proposal) continue;
    proposalsGenerated++;

    // Check admission control
    writeStateSnapshot(
      { macro_state: "PROCESSING_QUEUE", micro_state: "ADMITTING", current_candidate_id: proposal.id },
      root
    );
    const admission = admitCandidate(proposal, { patchesAttemptedThisCycle: proposalsGenerated, patchesAppliedThisWeek: appliedCount }, root);
    if (!admission.admitted) {
      if (admission.deferred) {
        writeStateSnapshot({ macro_state: "PROCESSING_QUEUE", micro_state: "DEFERRED", current_candidate_id: proposal.id }, root);
        notes.push(`Candidate ${proposal.id} DEFERRED to next batch: ${admission.reasons.join("; ")}`);
      } else {
        rejectedCount++;
        writeStateSnapshot({ macro_state: "PROCESSING_QUEUE", micro_state: "REJECTED", current_candidate_id: proposal.id }, root);
        notes.push(`Candidate ${proposal.id} REJECTED by admission control: ${admission.reasons.join("; ")}`);
      }
      continue;
    }
    admittedCount++;

    if (options.dryRun) {
      notes.push(`Candidate ${proposal.id} ADMITTED (dry-run mode; skipping gate & apply)`);
      continue;
    }

    // Run runtime verification & benchmark gate (isolated worktree by default to protect workspace)
    writeStateSnapshot(
      { macro_state: "PROCESSING_QUEUE", micro_state: "GATING", current_candidate_id: proposal.id },
      root
    );
    let gateDecision: GateDecision;
    if (options.useIsolatedWorktree !== false) {
      const wtResult = await evaluateInIsolatedWorktree(baseline, proposal, { repoRoot: root });
      gateDecision = wtResult.decision;
    } else {
      const afterBench = await runBench("HEAD");
      gateDecision = evaluateGate(baseline, afterBench, 0.0, proposal);
    }
    if (!gateDecision.passed) {
      rejectedCount++;
      writeStateSnapshot({ macro_state: "PROCESSING_QUEUE", micro_state: "REJECTED", current_candidate_id: proposal.id }, root);
      notes.push(`Candidate ${proposal.id} REJECTED by evaluation gate: ${gateDecision.reasons.join("; ")}`);
      continue;
    }

    // Apply patch
    writeStateSnapshot(
      { macro_state: "PROCESSING_QUEUE", micro_state: "APPLYING", current_candidate_id: proposal.id },
      root
    );
    const applyRes = applyPatchCommit(proposal, gateDecision, root);
    if (applyRes.success) {
      appliedCount++;
      notes.push(`Candidate ${proposal.id} successfully APPLIED: commit ${applyRes.commitHash}`);
      // Deploy approved multi-artifacts globally to ~/.pi/agent/
      writeStateSnapshot(
        { macro_state: "PROCESSING_QUEUE", micro_state: "DEPLOYING", current_candidate_id: proposal.id },
        root
      );
      const deployRes = deployCandidate(proposal);
      if (deployRes.deployed) {
        notes.push(`Candidate ${proposal.id} DEPLOYED ${deployRes.deployed_artifacts.length} artifact(s) globally to pi agent`);
      }
      writeStateSnapshot({ macro_state: "PROCESSING_QUEUE", micro_state: "COMPLETED", current_candidate_id: proposal.id }, root);
    } else {
      rejectedCount++;
      writeStateSnapshot({ macro_state: "PROCESSING_QUEUE", micro_state: "REJECTED", current_candidate_id: proposal.id }, root);
      notes.push(`Candidate ${proposal.id} apply failed: ${applyRes.error}`);
    }
  }

  writeStateSnapshot({ macro_state: "FINALIZING", micro_state: "NONE" }, root);
  writeStateSnapshot({ macro_state: "IDLE", micro_state: "NONE" }, root);

  return {
    timestamp: new Date().toISOString(),
    clusters_found: clusters.length,
    qualifying_clusters: qualifying.length,
    proposals_generated: proposalsGenerated,
    admitted_count: admittedCount,
    applied_count: appliedCount,
    rejected_count: rejectedCount,
    rollback_occurred: rollbackOccurred,
    notes,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runEvolutionCycle({ dryRun: true }).then((rep) => {
    console.log(JSON.stringify(rep, null, 2));
  });
}
