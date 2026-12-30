import { readLedger, clusterSignals } from "./cluster.ts";
import { getLedgerPath } from "./ledger-path.ts";
import { synthesizeProposal } from "./strategy/propose.ts";
import { validateProposalQuality } from "./strategy/quality.ts";
import type { ProposalSynthesizer } from "./strategy/synthesizer-interface.ts";
import type { CandidateProposal } from "./strategy/propose.ts";
import { admitCandidate, loadCaps } from "./enforce/admit.ts";
import { evaluateInIsolatedWorktree } from "./enforce/worktree-gate.ts";
import { runBench, type BenchRunSummary } from "./run-bench.ts";
import { applyPatchCommit } from "./enforce/apply.ts";
import { executeRollback } from "./enforce/rollback.ts";
import { pruneArtifacts } from "./enforce/prune.ts";
import { deployCandidate } from "./enforce/deploy.ts";
import { writeStateSnapshot, recoverFromCrashIfNeeded } from "./statechart.ts";
import {
  appendCycleLog,
  computeCycleHistoryState,
  readAppliedSignatures,
} from "./cycle-log.ts";

export interface CycleReport {
  status?: "completed" | "failed";
  timestamp: string;
  clusters_found: number;
  qualifying_clusters: number;
  proposals_generated: number;
  admitted_count: number;
  applied_count: number;
  rejected_count: number;
  deferred_count: number;
  rollback_occurred: boolean;
  notes: string[];
}

export interface CycleOptions {
  dryRun?: boolean;
  root?: string;
  synthesizer?: ProposalSynthesizer;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runEvolutionCycle(options: CycleOptions = {}): Promise<CycleReport> {
  const root = options.root ?? process.cwd();
  const dryRun = options.dryRun === true;
  const notes: string[] = [];
  const startedAt = Date.now();
  const cycleId = `cycle-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const setState = (snapshot: Parameters<typeof writeStateSnapshot>[0]): void => {
    if (!dryRun) writeStateSnapshot(snapshot, root);
  };

  let clusters: ReturnType<typeof clusterSignals> = [];
  let qualifying: ReturnType<typeof clusterSignals> = [];
  let proposalsGenerated = 0;
  let synthesisAttempts = 0;
  let admittedCount = 0;
  let appliedCount = 0;
  let rejectedCount = 0;
  let deferredCount = 0;
  let rollbackOccurred = false;
  let tokensUsedThisCycle = 0;
  let cycleStatus: "completed" | "failed" = "completed";

  const caps = loadCaps(root);
  const history = computeCycleHistoryState(root, startedAt);
  let patchesAppliedThisWeek = history.patchesAppliedThisWeek;

  try {
    if (history.cyclesToday >= caps.caps.daily.max_cycles) {
      notes.push(`Daily cycle cap reached (${history.cyclesToday} >= ${caps.caps.daily.max_cycles}); skipping cycle.`);
      return {
        timestamp: new Date().toISOString(),
        clusters_found: 0,
        qualifying_clusters: 0,
        proposals_generated: 0,
        admitted_count: 0,
        applied_count: 0,
        rejected_count: 0,
        deferred_count: 0,
        rollback_occurred: false,
        notes,
      };
    }

    if (history.lastCycleTs) {
      const elapsedMinutes = (startedAt - Date.parse(history.lastCycleTs)) / 60000;
      if (Number.isFinite(elapsedMinutes) && elapsedMinutes < caps.caps.per_cycle.min_gap_minutes) {
        notes.push(
          `Minimum cycle gap not met (${elapsedMinutes.toFixed(1)} < ${caps.caps.per_cycle.min_gap_minutes} minutes); skipping cycle.`
        );
        return {
          timestamp: new Date().toISOString(),
          clusters_found: 0,
          qualifying_clusters: 0,
          proposals_generated: 0,
          admitted_count: 0,
          applied_count: 0,
          rejected_count: 0,
          deferred_count: 0,
          rollback_occurred: false,
          notes,
        };
      }
    }

    if (!dryRun) {
      const recovery = recoverFromCrashIfNeeded(root);
      if (recovery.recovered && recovery.note) notes.push(recovery.note);
    }

    setState({ macro_state: "READING_LEDGER", micro_state: "NONE" });

    let synthesizer = options.synthesizer;
    if (!synthesizer && !dryRun) {
      try {
        const llm = await import("./strategy/propose-llm.ts");
        const config = llm.loadModelsConfig(root);
        try {
          const swarm = await import("./strategy/propose-swarm.ts");
          synthesizer = swarm.createDefaultSwarmSynthesizer(config);
        } catch (swarmErr: unknown) {
          notes.push(`Swarm synthesizer unavailable; using HeadlessPiSynthesizer: ${errorMessage(swarmErr)}`);
          synthesizer = new llm.HeadlessPiSynthesizer(config);
        }
      } catch (err: unknown) {
        notes.push(`Headless synthesizer unavailable; using deterministic heuristic: ${errorMessage(err)}`);
      }
    }

    const entries = readLedger(getLedgerPath(root));
    clusters = clusterSignals(entries, 2);
    qualifying = clusters.filter((c) => c.qualifies_for_patch);
    notes.push(`Found ${clusters.length} clusters (${qualifying.length} qualify for patch).`);

    const appliedSignatures = readAppliedSignatures(root);
    const clustersToProcess = qualifying.filter((c) => {
      if (appliedSignatures.has(c.signature)) {
        notes.push(`Cluster ${c.signature} already has an applied patch; skipping.`);
        return false;
      }
      return true;
    });

    setState({ macro_state: "EVALUATING_BASELINE", micro_state: "NONE" });
    let baseline: BenchRunSummary = await runBench("HEAD", root);
    if (baseline.pass_rate < 1.0) {
      setState({ macro_state: "RECOVERING", micro_state: "NONE" });
      notes.push(
        `Current harness has regressions (pass_rate ${baseline.pass_rate} < 1.0). Checking if rollback is needed.`
      );
      const rb = executeRollback("Active rule set regressed benchmark", root);
      if (rb.rolled_back) {
        rollbackOccurred = true;
        notes.push(`Automatic rollback executed for patch ${rb.reverted_patch_id}: commit ${rb.target_commit}`);
        baseline = await runBench("HEAD", root);
      }
      if (baseline.pass_rate < 1.0) {
        notes.push("Baseline still regresses after recovery; aborting patch cycle.");
        return {
          timestamp: new Date().toISOString(),
          clusters_found: clusters.length,
          qualifying_clusters: qualifying.length,
          proposals_generated: proposalsGenerated,
          admitted_count: admittedCount,
          applied_count: appliedCount,
          rejected_count: rejectedCount,
          deferred_count: deferredCount,
          rollback_occurred: rollbackOccurred,
          notes,
        };
      }
    }

    setState({ macro_state: "PROCESSING_QUEUE", micro_state: "NONE" });

    const maxCandidatePatches = caps.caps.per_cycle.max_candidate_patches;
    for (let i = 0; i < clustersToProcess.length; i++) {
      const cluster = clustersToProcess[i];
      if (synthesisAttempts >= maxCandidatePatches) {
        const remaining = clustersToProcess.length - i;
        deferredCount += remaining;
        notes.push(
          `Per-cycle candidate patch cap reached (${synthesisAttempts} >= ${maxCandidatePatches}); deferring ${remaining} remaining cluster(s).`
        );
        break;
      }
      const wallTimeMinutes = (Date.now() - startedAt) / 60000;
      if (
        wallTimeMinutes >= caps.caps.per_cycle.max_wall_time_minutes ||
        tokensUsedThisCycle >= caps.caps.per_cycle.max_tokens
      ) {
        const remaining = clustersToProcess.length - i;
        deferredCount += remaining;
        notes.push(
          `Per-cycle cap reached before cluster ${cluster.signature} (wall=${wallTimeMinutes.toFixed(2)}m, tokens=${tokensUsedThisCycle}); deferring ${remaining} remaining cluster(s).`
        );
        break;
      }

      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "SYNTHESIZING",
        details: `Synthesizing proposal for ${cluster.signature}`,
      });

      synthesisAttempts++;
      let proposal: CandidateProposal | null = null;
      if (synthesizer) {
        proposal = await synthesizer.synthesize(cluster, { root });
      } else if (dryRun) {
        proposal = synthesizeProposal(cluster);
      }
      tokensUsedThisCycle += synthesizer?.getLastTokenUsage?.() ?? 0;
      if (!proposal) {
        rejectedCount++;
        setState({
          macro_state: "PROCESSING_QUEUE",
          micro_state: "REJECTED",
        });
        notes.push(`No grounded proposal generated for cluster ${cluster.signature}; skipped.`);
        continue;
      }

      proposalsGenerated++;
      const quality = validateProposalQuality(proposal, cluster);
      if (!quality.valid) {
        rejectedCount++;
        setState({
          macro_state: "PROCESSING_QUEUE",
          micro_state: "REJECTED",
          current_candidate_id: proposal.id,
        });
        notes.push(`Candidate ${proposal.id} REJECTED by quality gate: ${quality.reasons.join("; ")}`);
        continue;
      }
      const attemptedBefore = proposalsGenerated - 1;

      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "ADMITTING",
        current_candidate_id: proposal.id,
      });
      const admission = admitCandidate(
        proposal,
        {
          patchesAttemptedThisCycle: attemptedBefore,
          patchesAppliedThisWeek,
          tokensUsedThisCycle,
          tokensUsedThisWeek: history.tokensUsedThisWeek + tokensUsedThisCycle,
          wallTimeMinutes: (Date.now() - startedAt) / 60000,
          cyclesToday: history.cyclesToday,
          lastCycleTs: history.lastCycleTs,
          nowMs: Date.now(),
        },
        root,
        { dryRun }
      );
      if (!admission.admitted) {
        if (admission.deferred) {
          deferredCount++;
          setState({
            macro_state: "PROCESSING_QUEUE",
            micro_state: "DEFERRED",
            current_candidate_id: proposal.id,
          });
          notes.push(`Candidate ${proposal.id} DEFERRED to next batch: ${admission.reasons.join("; ")}`);
        } else {
          rejectedCount++;
          setState({
            macro_state: "PROCESSING_QUEUE",
            micro_state: "REJECTED",
            current_candidate_id: proposal.id,
          });
          notes.push(`Candidate ${proposal.id} REJECTED by admission control: ${admission.reasons.join("; ")}`);
        }
        continue;
      }
      admittedCount++;

      if (dryRun) {
        notes.push(`Candidate ${proposal.id} ADMITTED (dry-run mode; skipping gate & apply)`);
        continue;
      }

      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "GATING",
        current_candidate_id: proposal.id,
      });
      const wtResult = await evaluateInIsolatedWorktree(baseline, proposal, { repoRoot: root });
      const gateDecision = wtResult.decision;
      if (!gateDecision.passed) {
        rejectedCount++;
        setState({
          macro_state: "PROCESSING_QUEUE",
          micro_state: "REJECTED",
          current_candidate_id: proposal.id,
        });
        notes.push(`Candidate ${proposal.id} REJECTED by evaluation gate: ${gateDecision.reasons.join("; ")}`);
        continue;
      }

      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "APPLYING",
        current_candidate_id: proposal.id,
      });
      const applyRes = applyPatchCommit(proposal, gateDecision, root);
      if (!applyRes.success) {
        rejectedCount++;
        setState({
          macro_state: "PROCESSING_QUEUE",
          micro_state: "REJECTED",
          current_candidate_id: proposal.id,
        });
        notes.push(`Candidate ${proposal.id} apply failed: ${applyRes.error}`);
        continue;
      }

      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "DEPLOYING",
        current_candidate_id: proposal.id,
      });
      const deployRes = deployCandidate(proposal, undefined, root, true);
      if (!deployRes.deployed) {
        const rb = executeRollback(proposal.id, root);
        rollbackOccurred = true;
        rejectedCount++;
        setState({
          macro_state: "PROCESSING_QUEUE",
          micro_state: "REJECTED",
          current_candidate_id: proposal.id,
        });
        notes.push(
          `Candidate ${proposal.id} DEPLOY failed (${deployRes.reasons.join("; ")}); rollback ${rb.rolled_back ? "executed" : "failed"}`
        );
        continue;
      }

      appliedCount++;
      patchesAppliedThisWeek++;
      notes.push(
        `Candidate ${proposal.id} successfully APPLIED: commit ${applyRes.commitHash}; DEPLOYED ${deployRes.deployed_artifacts.length} artifact(s)`
      );
      try {
        const pruned = pruneArtifacts({ repoRoot: root });
        if (pruned.pruned_count > 0) {
          notes.push(`Pruned ${pruned.pruned_count} decommissioned artifact(s): ${pruned.decommissioned.join(", ")}`);
        }
      } catch (err: unknown) {
        notes.push(`Artifact prune check failed: ${errorMessage(err)}`);
      }
      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "COMPLETED",
        current_candidate_id: proposal.id,
      });

      try {
        baseline = await runBench("HEAD", root);
      } catch (err: unknown) {
        notes.push(`Post-apply baseline refresh failed: ${errorMessage(err)}`);
      }
    }
  } catch (err: unknown) {
    cycleStatus = "failed";
    notes.push(`Cycle failed: ${errorMessage(err)}`);
  } finally {
    if (!dryRun) {
      setState({ macro_state: "FINALIZING", micro_state: "NONE" });
      setState({ macro_state: "IDLE", micro_state: "NONE" });
      const wallTimeMinutes = (Date.now() - startedAt) / 60000;
      try {
        appendCycleLog(
          {
            ts: new Date().toISOString(),
            cycle_id: cycleId,
            status: cycleStatus,
            proposals_generated: proposalsGenerated,
            admitted_count: admittedCount,
            applied_count: appliedCount,
            rejected_count: rejectedCount,
            deferred_count: deferredCount,
            rollback_occurred: rollbackOccurred,
            tokens_used: tokensUsedThisCycle,
            wall_time_minutes: Number(wallTimeMinutes.toFixed(4)),
            notes,
          },
          root
        );
      } catch (err: unknown) {
        notes.push(`Cycle log write failed: ${errorMessage(err)}`);
      }
    }
  }

  return {
    status: cycleStatus,
    timestamp: new Date().toISOString(),
    clusters_found: clusters.length,
    qualifying_clusters: qualifying.length,
    proposals_generated: proposalsGenerated,
    admitted_count: admittedCount,
    applied_count: appliedCount,
    rejected_count: rejectedCount,
    deferred_count: deferredCount,
    rollback_occurred: rollbackOccurred,
    notes,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runEvolutionCycle({ dryRun: true }).then((rep) => {
    console.log(JSON.stringify(rep, null, 2));
  });
}
