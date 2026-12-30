-------------------------------- MODULE McnessLifecycle --------------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

(***************************************************************************)
(* High-level formal specification of the mcness autonomous cycle lifecycle *)
(* Models: HFSM snapshot transitions (statechart.ts/run-cycle.ts), cycle    *)
(* lock acquisition and release (watch.ts/watch-core.ts), crash/abort      *)
(* recovery (statechart.ts/watch.ts), candidate admission filtering and    *)
(* per-cycle cap deferral (enforce/admit.ts), and gate/apply/deploy        *)
(* outcomes (enforce/gate.ts, worktree-gate.ts, apply.ts, deploy.ts).      *)
(***************************************************************************)

CONSTANTS
    MaxCandidatesPerCycle,  \* Model bound for caps.per_cycle.max_candidate_patches
    MaxClusters             \* Model bound on qualifying clusters per cycle

VARIABLES
    macroState,             \* Last persisted MacroState (statechart.ts)
    microState,             \* Last persisted MicroState (statechart.ts)
    cycleLockHeld,          \* TRUE if evolution/builder/cycle.lock is held
    cyclePidAlive,          \* TRUE if the process that owns the live cycle is alive
    proposalsGenerated,     \* proposalsGenerated in run-cycle.ts (per cycle)
    patchesApplied,         \* appliedCount in run-cycle.ts (incremented after deploy)
    candidateTouchesL1      \* TRUE if active candidate targets L1/L1 paths/invalid policy

vars == <<macroState, microState, cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* Mirrors statechart.ts MacroState / MicroState unions. CRASH_RECOVERED and
\* RUNTIME_VERIFYING are declared in TypeScript but no transition writes them.
MacroStates == {"IDLE", "READING_LEDGER", "EVALUATING_BASELINE", "RECOVERING", "PROCESSING_QUEUE", "FINALIZING", "CRASH_RECOVERED"}
MicroStates == {"NONE", "SYNTHESIZING", "ADMITTING", "RUNTIME_VERIFYING", "GATING", "APPLYING", "DEPLOYING", "COMPLETED", "REJECTED", "DEFERRED"}
WorkingMacroStates == {"READING_LEDGER", "EVALUATING_BASELINE", "RECOVERING", "PROCESSING_QUEUE", "FINALIZING"}

(***************************************************************************)
(* Initial State                                                           *)
(***************************************************************************)
Init ==
    /\ macroState = "IDLE"
    /\ microState = "NONE"
    /\ cycleLockHeld = FALSE
    /\ cyclePidAlive = FALSE
    /\ proposalsGenerated = 0
    /\ patchesApplied = 0
    /\ candidateTouchesL1 = FALSE

(***************************************************************************)
(* Lifecycle Actions                                                       *)
(***************************************************************************)

\* watch.ts:82-89 acquireLock(cycle.lock) + run-cycle.ts:67-107:
\* daily/min-gap gates pass, then statechart.writeStateSnapshot(READING_LEDGER).
\* Covers a clean start with no stale snapshot.
StartCycle ==
    /\ macroState = "IDLE"
    /\ cyclePidAlive = FALSE
    /\ cycleLockHeld' = TRUE
    /\ cyclePidAlive' = TRUE
    /\ macroState' = "READING_LEDGER"
    /\ microState' = "NONE"
    /\ proposalsGenerated' = 0
    /\ patchesApplied' = 0
    /\ candidateTouchesL1' = FALSE

\* run-cycle.ts:67-99 + 333-335: daily cycle cap or min-gap gate returns early
\* before READING_LEDGER; the finally block still writes FINALIZING then IDLE.
SkipCycleAtEntry ==
    /\ macroState = "IDLE"
    /\ cyclePidAlive = FALSE
    /\ cycleLockHeld' = TRUE
    /\ cyclePidAlive' = TRUE
    /\ macroState' = "FINALIZING"
    /\ microState' = "NONE"
    /\ proposalsGenerated' = 0
    /\ patchesApplied' = 0
    /\ candidateTouchesL1' = FALSE

\* run-cycle.ts:67-99 + 333-335: same early-return is evaluated BEFORE
\* recoverFromCrashIfNeeded; a stale non-IDLE snapshot with a dead PID is
\* overwritten by FINALIZING/IDLE instead of taking RecoverStaleSnapshot.
SkipStaleCycleAtEntry ==
    /\ macroState # "IDLE"
    /\ cyclePidAlive = FALSE
    /\ cycleLockHeld' = TRUE
    /\ cyclePidAlive' = TRUE
    /\ macroState' = "FINALIZING"
    /\ microState' = "NONE"
    /\ proposalsGenerated' = 0
    /\ patchesApplied' = 0
    /\ candidateTouchesL1' = FALSE

\* run-cycle.ts:102-106 + statechart.ts:97-128: a stale non-IDLE snapshot
\* from a dead process is healed by recoverFromCrashIfNeeded. The watcher
\* has acquired cycle.lock; recovery resets snapshot to IDLE/NONE.
RecoverStaleSnapshot ==
    /\ macroState # "IDLE"
    /\ cyclePidAlive = FALSE
    /\ macroState' = "IDLE"
    /\ microState' = "NONE"
    /\ cycleLockHeld' = TRUE
    /\ cyclePidAlive' = TRUE
    /\ proposalsGenerated' = 0
    /\ patchesApplied' = 0
    /\ candidateTouchesL1' = FALSE

\* run-cycle.ts:107: immediately after recovery reset, write READING_LEDGER.
BeginCycleAfterRecovery ==
    /\ macroState = "IDLE"
    /\ cycleLockHeld = TRUE
    /\ cyclePidAlive = TRUE
    /\ macroState' = "READING_LEDGER"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* SIGKILL/OOM: snapshot and lock file stay behind, live process disappears.
SimulateProcessCrash ==
    /\ cyclePidAlive = TRUE
    /\ cyclePidAlive' = FALSE
    /\ UNCHANGED <<macroState, microState, cycleLockHeld, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* watch.ts:92-96 catches an error escaping runEvolutionCycle and releases
\* cycle.lock without finalizing the snapshot; the next run heals the
\* non-IDLE snapshot (or overwrites it via SkipStaleCycleAtEntry).
AbortCycleReleasesLock ==
    /\ macroState \in WorkingMacroStates
    /\ cyclePidAlive = TRUE
    /\ cycleLockHeld = TRUE
    /\ cycleLockHeld' = FALSE
    /\ cyclePidAlive' = FALSE
    /\ UNCHANGED <<macroState, microState, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:107 -> 140: ledger read and baseline evaluation start.
ReadLedgerAndEvaluateBaseline ==
    /\ macroState = "READING_LEDGER"
    /\ cyclePidAlive = TRUE
    /\ macroState' = "EVALUATING_BASELINE"
    /\ UNCHANGED <<microState, cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:140-169: baseline passes, enter PROCESSING_QUEUE with NO microstate.
StartProcessingQueue ==
    /\ macroState = "EVALUATING_BASELINE"
    /\ cyclePidAlive = TRUE
    /\ macroState' = "PROCESSING_QUEUE"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:142-152: baseline pass_rate < 1.0 writes RECOVERING before rollback.
RecoverBaselineRegression ==
    /\ macroState = "EVALUATING_BASELINE"
    /\ cyclePidAlive = TRUE
    /\ macroState' = "RECOVERING"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:142-169: after executeRollback the refreshed baseline passes,
\* so the same cycle continues with PROCESSING_QUEUE/NONE.
CompleteRecovery ==
    /\ macroState = "RECOVERING"
    /\ cyclePidAlive = TRUE
    /\ macroState' = "PROCESSING_QUEUE"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:153-159 + 333-335: baseline still regresses after rollback,
\* the cycle returns and finally writes FINALIZING (then IDLE).
AbortAfterFailedRecovery ==
    /\ macroState = "RECOVERING"
    /\ cyclePidAlive = TRUE
    /\ macroState' = "FINALIZING"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:85-87 / 173-198: each qualifying cluster writes SYNTHESIZING
\* (unless the per-cycle wall-time/token check breaks the loop; that is
\* abstracted by allowing FinishProcessingQueue from any resolved microstate).
EnterSynthesizing ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState \in {"NONE", "COMPLETED", "REJECTED", "DEFERRED"}
    /\ cyclePidAlive = TRUE
    /\ proposalsGenerated < MaxClusters
    /\ microState' = "SYNTHESIZING"
    /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:190-205: synthesizeProposal (or fallback heuristic) returns a
\* non-null proposal, proposalsGenerated++ and ADMITTING is written.
\* candidateTouchesL1 abstracts target_layer === "L1" plus forbidden paths
\* and other validateCandidatePolicy rejections.
SynthesizeCandidate ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "SYNTHESIZING"
    /\ cyclePidAlive = TRUE
    /\ proposalsGenerated < MaxClusters
    /\ \E isL1 \in {TRUE, FALSE}:
        /\ candidateTouchesL1' = isL1
        /\ proposalsGenerated' = proposalsGenerated + 1
        /\ microState' = "ADMITTING"
        /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, patchesApplied>>

\* run-cycle.ts:207-220 + admit.ts:157-222: validateCandidatePolicy runs BEFORE
\* caps, so L1/invalid-policy candidates are rejected even when the per-cycle
\* cap is reached. Otherwise the caller passes patchesAttemptedThisCycle =
\* proposalsGenerated - 1, so deferral happens when proposalsGenerated >
\* MaxCandidatesPerCycle. Clean candidates enter GATING.
AdmitCandidateAction ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "ADMITTING"
    /\ cyclePidAlive = TRUE
    /\ IF candidateTouchesL1 = TRUE
       THEN /\ microState' = "REJECTED"
            /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>
       ELSE IF proposalsGenerated > MaxCandidatesPerCycle
       THEN /\ microState' = "DEFERRED"
            /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>
       ELSE /\ microState' = "GATING"
            /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:249-262 + gate.ts/worktree-gate.ts: validation, smoke and
\* benchmark comparison decide pass/fail; the model treats the decision as
\* an unconstrained boolean after a candidate reaches GATING.
GateEvaluateAction ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "GATING"
    /\ cyclePidAlive = TRUE
    /\ \E passesGate \in {TRUE, FALSE}:
        /\ microState' = IF passesGate THEN "APPLYING" ELSE "REJECTED"
        /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:267-280 + apply.ts:40-151: applyPatchCommit either succeeds
\* (APPLYING -> DEPLOYING) or fails (APPLYING -> REJECTED). appliedCount is
\* NOT incremented here; it increments only after a successful deploy.
ApplyPatchAction ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "APPLYING"
    /\ cyclePidAlive = TRUE
    /\ \E applySucceeds \in {TRUE, FALSE}:
        /\ microState' = IF applySucceeds THEN "DEPLOYING" ELSE "REJECTED"
        /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:284-323 + deploy.ts:106-352: deployCandidate success writes
\* COMPLETED and increments appliedCount; deploy failure runs rollback,
\* writes REJECTED, and does not increment appliedCount.
DeployPatchAction ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "DEPLOYING"
    /\ cyclePidAlive = TRUE
    /\ \E deploySucceeds \in {TRUE, FALSE}:
        /\ microState' = IF deploySucceeds THEN "COMPLETED" ELSE "REJECTED"
        /\ patchesApplied' = IF deploySucceeds THEN patchesApplied + 1 ELSE patchesApplied
        /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, proposalsGenerated, candidateTouchesL1>>

\* run-cycle.ts:164-169: after the qualifying-cluster loop writes FINALIZING.
\* Finishing from NONE covers an empty qualifying_clusters array or an early
\* wall-time/token break; resolved microstates cover any number of clusters.
FinishProcessingQueue ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState \in {"NONE", "COMPLETED", "REJECTED", "DEFERRED"}
    /\ cyclePidAlive = TRUE
    /\ macroState' = "FINALIZING"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* run-cycle.ts:334: FINALIZING -> IDLE; runEvolutionCycle returns while watch
\* still holds cycle.lock until its finally block releases it.
FinishFinalizing ==
    /\ macroState = "FINALIZING"
    /\ cyclePidAlive = TRUE
    /\ macroState' = "IDLE"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, proposalsGenerated, patchesApplied, candidateTouchesL1>>

\* watch.ts:94-95 finally: releaseLock(cycle.lock).
ReleaseCycleLock ==
    /\ macroState = "IDLE"
    /\ cycleLockHeld = TRUE
    /\ cyclePidAlive = TRUE
    /\ cycleLockHeld' = FALSE
    /\ cyclePidAlive' = FALSE
    /\ UNCHANGED <<macroState, microState, proposalsGenerated, patchesApplied, candidateTouchesL1>>

(***************************************************************************)
(* Next State Relation                                                     *)
(***************************************************************************)
Next ==
    \/ StartCycle
    \/ SkipCycleAtEntry
    \/ SkipStaleCycleAtEntry
    \/ RecoverStaleSnapshot
    \/ BeginCycleAfterRecovery
    \/ SimulateProcessCrash
    \/ AbortCycleReleasesLock
    \/ ReadLedgerAndEvaluateBaseline
    \/ StartProcessingQueue
    \/ RecoverBaselineRegression
    \/ CompleteRecovery
    \/ AbortAfterFailedRecovery
    \/ EnterSynthesizing
    \/ SynthesizeCandidate
    \/ AdmitCandidateAction
    \/ GateEvaluateAction
    \/ ApplyPatchAction
    \/ DeployPatchAction
    \/ FinishProcessingQueue
    \/ FinishFinalizing
    \/ ReleaseCycleLock

(***************************************************************************)
(* Invariants (The Constitutional Laws)                                    *)
(***************************************************************************)

\* Invariant 1: every persisted/derived value stays within the TypeScript
\* union and counter domains (includes declared-but-unused states).
TypeOK ==
    /\ macroState \in MacroStates
    /\ microState \in MicroStates
    /\ cycleLockHeld \in BOOLEAN
    /\ cyclePidAlive \in BOOLEAN
    /\ proposalsGenerated \in Nat
    /\ patchesApplied \in Nat
    /\ candidateTouchesL1 \in BOOLEAN

\* Invariant 2: L1 Constitution Non-Tampering. A candidate is rejected before
\* GATING if it touches L1; it can never reach APPLYING or DEPLOYING.
L1NonTampering ==
    (microState \in {"APPLYING", "DEPLOYING"}) => (candidateTouchesL1 = FALSE)

\* Invariant 3: Bounded Caps. Patches applied in one cycle never exceed the
\* per-cycle candidate cap, even though the loop keeps deferring proposals
\* after the cap is reached. (MaxCandidatesPerCycle=2 is a small model bound;
\* the owner caps.yaml value is 100, and TLC checks the admission logic for
\* the configured bound.)
BoundedCaps ==
    /\ patchesApplied <= MaxCandidatesPerCycle
    /\ proposalsGenerated <= MaxClusters

\* Invariant 4: Lock Consistency. Whenever a live process is in a working
\* macro state it holds cycle.lock; stale snapshots with a dead process are
\* excluded because they are precisely what recovery must heal.
LockConsistency ==
    (cyclePidAlive = TRUE /\ macroState \in WorkingMacroStates) => (cycleLockHeld = TRUE)

=============================================================================
