import { readLedger, clusterSignals } from "./cluster.ts";
import { getLedgerPath } from "./ledger-path.ts";
import { synthesizeProposal } from "./strategy/propose.ts";
import { extractClusterEvidenceTokens, validateProposalQuality } from "./strategy/quality.ts";
import type { ProposalSynthesizer } from "./strategy/synthesizer-interface.ts";
import type { CandidateProposal } from "./strategy/propose.ts";
import { admitCandidate, loadCaps } from "./enforce/admit.ts";
import { evaluateInIsolatedWorktree } from "./enforce/worktree-gate.ts";
import type { GateDecision } from "./enforce/gate.ts";
import { runBench, type BenchRunSummary } from "./run-bench.ts";
import { executeRollback } from "./enforce/rollback.ts";
import { pruneArtifacts } from "./enforce/prune.ts";
import { publishCandidatePatch, type PublishOptions, type PublishResult } from "./enforce/publish.ts";
import { writeStateSnapshot, recoverFromCrashIfNeeded } from "./statechart.ts";
import {
  appendCycleLog,
  computeCycleHistoryState,
  readAppliedSignatures,
} from "./cycle-log.ts";
import {
  hashEvidenceTokens,
  isClusterAttemptBlocked,
  readClusterAttempts,
  recordClusterAttempt,
} from "./cluster-attempts.ts";

const DEFAULT_CLUSTER_TIMEOUT_MS = 9 * 60 * 1000;
const DEFAULT_HEARTBEAT_MS = 30 * 1000;

export interface CycleReport {
  status?: "completed" | "failed";
  fatal?: boolean;
  timestamp: string;
  clusters_found: number;
  qualifying_clusters: number;
  proposals_generated: number;
  admitted_count: number;
  applied_count: number;
  rejected_count: number;
  deferred_count: number;
  skipped_count: number;
  rollback_occurred: boolean;
  notes: string[];
}

export interface CycleOptions {
  dryRun?: boolean;
  root?: string;
  synthesizer?: ProposalSynthesizer;
  clusterTimeoutMs?: number;
  heartbeatMs?: number;
  onLog?: (line: string) => void;
  publishOptions?: PublishOptions;
  publisher?: (candidate: CandidateProposal, gate: GateDecision, options?: PublishOptions) => PublishResult;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runEvolutionCycle(options: CycleOptions = {}): Promise<CycleReport> {
  const root = options.root ?? process.cwd();
  const dryRun = options.dryRun === true;
  const notes: string[] = [];
  const pushNote = (message: string): void => {
    notes.push(message);
    options.onLog?.(message);
  };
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
  let skippedCount = 0;
  let rollbackOccurred = false;
  let tokensUsedThisCycle = 0;
  let cycleStatus: "completed" | "failed" = "completed";
  let fatal = false;

  const caps = loadCaps(root);
  const history = computeCycleHistoryState(root, startedAt);
  let patchesAppliedThisWeek = history.patchesAppliedThisWeek;

  try {
    if (history.cyclesToday >= caps.caps.daily.max_cycles) {
      pushNote(`Daily cycle cap reached (${history.cyclesToday} >= ${caps.caps.daily.max_cycles}); skipping cycle.`);
      return {
        timestamp: new Date().toISOString(),
        clusters_found: 0,
        qualifying_clusters: 0,
        proposals_generated: 0,
        admitted_count: 0,
        applied_count: 0,
        rejected_count: 0,
        deferred_count: 0,
        skipped_count: 0,
        rollback_occurred: false,
        notes,
      };
    }

    if (history.lastCycleTs) {
      const elapsedMinutes = (startedAt - Date.parse(history.lastCycleTs)) / 60000;
      if (Number.isFinite(elapsedMinutes) && elapsedMinutes < caps.caps.per_cycle.min_gap_minutes) {
        pushNote(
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
          skipped_count: 0,
          rollback_occurred: false,
          notes,
        };
      }
    }

    if (!dryRun) {
      const recovery = recoverFromCrashIfNeeded(root);
      if (recovery.recovered && recovery.note) pushNote(recovery.note);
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
          pushNote(`Swarm synthesizer unavailable; using HeadlessPiSynthesizer: ${errorMessage(swarmErr)}`);
          synthesizer = new llm.HeadlessPiSynthesizer(config);
        }
      } catch (err: unknown) {
        pushNote(`Headless synthesizer unavailable; using deterministic heuristic: ${errorMessage(err)}`);
      }
    }

    const entries = readLedger(getLedgerPath(root));
    clusters = clusterSignals(entries, 2);
    qualifying = clusters.filter((c) => c.qualifies_for_patch);
    pushNote(`Found ${clusters.length} clusters (${qualifying.length} qualify for patch).`);

    const appliedSignatures = readAppliedSignatures(root);
    const attempts = readClusterAttempts(root);
    const nowMs = Date.now();
    const evidenceBySignature = new Map<string, { tokens: string[]; hash: string }>();
    const noEvidence: typeof qualifying = [];
    const backedOff: typeof qualifying = [];
    const actionable: typeof qualifying = [];

    for (const c of qualifying) {
      if (appliedSignatures.has(c.signature)) {
        pushNote(`Cluster ${c.signature} already has an applied patch; skipping.`);
        continue;
      }
      const evidenceTokens = extractClusterEvidenceTokens(c);
      if (evidenceTokens.length === 0) {
        noEvidence.push(c);
        skippedCount++;
        continue;
      }
      const evidenceHash = hashEvidenceTokens(evidenceTokens);
      evidenceBySignature.set(c.signature, { tokens: evidenceTokens, hash: evidenceHash });
      if (isClusterAttemptBlocked(attempts[c.signature], evidenceHash, nowMs)) {
        backedOff.push(c);
        skippedCount++;
        continue;
      }
      actionable.push(c);
    }

    if (noEvidence.length > 0) {
      pushNote(
        `Skipped ${noEvidence.length} cluster(s) with no concrete evidence tokens (e.g. ${noEvidence
          .slice(0, 3)
          .map((c) => c.signature)
          .join(", ")}).`
      );
    }
    if (backedOff.length > 0) {
      pushNote(
        `Skipped ${backedOff.length} cluster(s) in retry backoff (e.g. ${backedOff
          .slice(0, 3)
          .map((c) => c.signature)
          .join(", ")}).`
      );
    }

    const clustersToProcess = [...actionable].sort((a, b) => {
      const ea = evidenceBySignature.get(a.signature)?.tokens.length ?? 0;
      const eb = evidenceBySignature.get(b.signature)?.tokens.length ?? 0;
      const scoreA = a.count * (1 + Math.min(ea, 10));
      const scoreB = b.count * (1 + Math.min(eb, 10));
      if (scoreB !== scoreA) return scoreB - scoreA;
      if (b.count !== a.count) return b.count - a.count;
      const lastSeen = b.last_seen.localeCompare(a.last_seen);
      if (lastSeen !== 0) return lastSeen;
      return a.signature.localeCompare(b.signature);
    });
    if (clustersToProcess.length > 0) {
      pushNote(`Prioritized ${clustersToProcess.length} actionable cluster(s) by evidence + occurrence.`);
    }

    setState({ macro_state: "EVALUATING_BASELINE", micro_state: "NONE" });
    let baseline: BenchRunSummary = await runBench("HEAD", root);
    if (baseline.pass_rate < 1.0) {
      setState({ macro_state: "RECOVERING", micro_state: "NONE" });
      pushNote(
        `Current harness has regressions (pass_rate ${baseline.pass_rate} < 1.0). Checking if rollback is needed.`
      );
      const rb = executeRollback("Active rule set regressed benchmark", root);
      if (rb.rolled_back) {
        rollbackOccurred = true;
        pushNote(`Automatic rollback executed for patch ${rb.reverted_patch_id}: commit ${rb.target_commit}`);
        baseline = await runBench("HEAD", root);
      }
      if (baseline.pass_rate < 1.0) {
        pushNote("Baseline still regresses after recovery; aborting patch cycle.");
        return {
          timestamp: new Date().toISOString(),
          clusters_found: clusters.length,
          qualifying_clusters: qualifying.length,
          proposals_generated: proposalsGenerated,
          admitted_count: admittedCount,
          applied_count: appliedCount,
          rejected_count: rejectedCount,
          deferred_count: deferredCount,
          skipped_count: skippedCount,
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
        pushNote(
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
        pushNote(
          `Per-cycle cap reached before cluster ${cluster.signature} (wall=${wallTimeMinutes.toFixed(2)}m, tokens=${tokensUsedThisCycle}); deferring ${remaining} remaining cluster(s).`
        );
        break;
      }

      const evidenceTokens = evidenceBySignature.get(cluster.signature)?.tokens ?? [];
      const remainingWallMs = Math.max(
        1,
        (caps.caps.per_cycle.max_wall_time_minutes - wallTimeMinutes) * 60_000,
      );
      const clusterTimeoutMs = Math.max(
        1,
        Math.min(options.clusterTimeoutMs ?? DEFAULT_CLUSTER_TIMEOUT_MS, remainingWallMs),
      );
      const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
      const clusterStartedAt = Date.now();

      pushNote(
        `Synthesizing cluster ${cluster.signature} (count=${cluster.count}, evidence_tokens=${evidenceTokens.length}, attempt=${synthesisAttempts + 1}).`
      );
      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "SYNTHESIZING",
        details: `Synthesizing proposal for ${cluster.signature}`,
      });

      synthesisAttempts++;
      let proposal: CandidateProposal | null = null;
      let timedOut = false;
      let synthesisError: string | null = null;
      const controller = new AbortController();
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let heartbeatHandle: ReturnType<typeof setInterval> | undefined;

      if (heartbeatMs > 0) {
        heartbeatHandle = setInterval(() => {
          const elapsedSec = Math.max(1, Math.floor((Date.now() - clusterStartedAt) / 1000));
          setState({
            macro_state: "PROCESSING_QUEUE",
            micro_state: "SYNTHESIZING",
            details: `Synthesizing proposal for ${cluster.signature} (${elapsedSec}s elapsed)`,
          });
          options.onLog?.(`Heartbeat: synthesizing cluster ${cluster.signature} (${elapsedSec}s elapsed)`);
        }, heartbeatMs);
        heartbeatHandle.unref?.();
      }

      try {
        if (synthesizer) {
          const synthPromise = Promise.resolve().then(() =>
            synthesizer!.synthesize(cluster, { root, signal: controller.signal }),
          );
          proposal = await new Promise<CandidateProposal | null>((resolve, reject) => {
            timeoutHandle = setTimeout(() => {
              timedOut = true;
              controller.abort();
              reject(new Error(`synthesis timeout after ${clusterTimeoutMs}ms`));
            }, clusterTimeoutMs);
            synthPromise.then(resolve, reject);
          });
        } else if (dryRun) {
          proposal = synthesizeProposal(cluster);
        }
      } catch (err: unknown) {
        rejectedCount++;
        setState({
          macro_state: "PROCESSING_QUEUE",
          micro_state: "REJECTED",
        });
        if (timedOut) {
          recordClusterAttempt(root, cluster.signature, "timeout", evidenceTokens);
          pushNote(
            `Cluster ${cluster.signature} synthesis timed out after ${Math.max(1, Math.round(clusterTimeoutMs / 1000))}s; recorded retry backoff.`
          );
        } else {
          synthesisError = errorMessage(err);
          recordClusterAttempt(root, cluster.signature, "synthesis_error", evidenceTokens);
          pushNote(`Cluster ${cluster.signature} synthesis failed: ${synthesisError}; recorded retry backoff.`);
        }
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (heartbeatHandle) clearInterval(heartbeatHandle);
      }
      tokensUsedThisCycle += synthesizer?.getLastTokenUsage?.() ?? 0;
      if (timedOut || synthesisError) continue;
      if (!proposal) {
        rejectedCount++;
        setState({
          macro_state: "PROCESSING_QUEUE",
          micro_state: "REJECTED",
        });
        recordClusterAttempt(root, cluster.signature, "no_proposal", evidenceTokens);
        pushNote(`No grounded proposal generated for cluster ${cluster.signature}; skipped with retry backoff.`);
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
        recordClusterAttempt(root, cluster.signature, "quality_rejected", evidenceTokens);
        pushNote(`Candidate ${proposal.id} REJECTED by quality gate: ${quality.reasons.join("; ")}`);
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
          pushNote(`Candidate ${proposal.id} DEFERRED to next batch: ${admission.reasons.join("; ")}`);
        } else {
          rejectedCount++;
          setState({
            macro_state: "PROCESSING_QUEUE",
            micro_state: "REJECTED",
            current_candidate_id: proposal.id,
          });
          recordClusterAttempt(root, cluster.signature, "admission_rejected", evidenceTokens);
          pushNote(`Candidate ${proposal.id} REJECTED by admission control: ${admission.reasons.join("; ")}`);
        }
        continue;
      }
      admittedCount++;

      if (dryRun) {
        pushNote(`Candidate ${proposal.id} ADMITTED (dry-run mode; skipping gate & apply)`);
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
        recordClusterAttempt(root, cluster.signature, "gate_rejected", evidenceTokens);
        pushNote(`Candidate ${proposal.id} REJECTED by evaluation gate: ${gateDecision.reasons.join("; ")}`);
        continue;
      }

      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "APPLYING",
        current_candidate_id: proposal.id,
      });
      const publishRes = options.publisher
        ? options.publisher(proposal, gateDecision, options.publishOptions)
        : publishCandidatePatch(proposal, gateDecision, options.publishOptions);
      if (!publishRes.success) {
        rejectedCount++;
        setState({
          macro_state: "PROCESSING_QUEUE",
          micro_state: "REJECTED",
          current_candidate_id: proposal.id,
        });
        recordClusterAttempt(root, cluster.signature, "publish_failed", evidenceTokens);
        pushNote(`Candidate ${proposal.id} PUBLISH failed: ${publishRes.reasons.join("; ")}`);
        if (publishRes.fatal) {
          cycleStatus = "failed";
          fatal = true;
          pushNote("Publish failed closed; stopping evolution cycle and watcher.");
          break;
        }
        continue;
      }

      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "DEPLOYING",
        current_candidate_id: proposal.id,
      });
      appliedCount++;
      patchesAppliedThisWeek++;
      pushNote(
        `Candidate ${proposal.id} successfully APPLIED: commit ${publishRes.merged_commit_hash ?? "unknown"}; PRs ${publishRes.mcness_pr ?? "-"} / ${publishRes.dstack_pr ?? "-"}; DEPLOYED ${publishRes.deployed_artifacts ?? 0} artifact(s)`
      );
      try {
        const pruned = pruneArtifacts({ repoRoot: root });
        if (pruned.pruned_count > 0) {
          pushNote(`Pruned ${pruned.pruned_count} decommissioned artifact(s): ${pruned.decommissioned.join(", ")}`);
        }
      } catch (err: unknown) {
        pushNote(`Artifact prune check failed: ${errorMessage(err)}`);
      }
      setState({
        macro_state: "PROCESSING_QUEUE",
        micro_state: "COMPLETED",
        current_candidate_id: proposal.id,
      });

      try {
        baseline = await runBench("HEAD", root);
      } catch (err: unknown) {
        pushNote(`Post-apply baseline refresh failed: ${errorMessage(err)}`);
      }
    }
  } catch (err: unknown) {
    cycleStatus = "failed";
    pushNote(`Cycle failed: ${errorMessage(err)}`);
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
            skipped_count: skippedCount,
            rollback_occurred: rollbackOccurred,
            tokens_used: tokensUsedThisCycle,
            wall_time_minutes: Number(wallTimeMinutes.toFixed(4)),
            notes,
          },
          root
        );
      } catch (err: unknown) {
        pushNote(`Cycle log write failed: ${errorMessage(err)}`);
      }
    }
  }

  return {
    status: cycleStatus,
    fatal,
    timestamp: new Date().toISOString(),
    clusters_found: clusters.length,
    qualifying_clusters: qualifying.length,
    proposals_generated: proposalsGenerated,
    admitted_count: admittedCount,
    applied_count: appliedCount,
    rejected_count: rejectedCount,
    deferred_count: deferredCount,
    skipped_count: skippedCount,
    rollback_occurred: rollbackOccurred,
    notes,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runEvolutionCycle({ dryRun: true }).then((rep) => {
    console.log(JSON.stringify(rep, null, 2));
  });
}
