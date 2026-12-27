-------------------------------- MODULE McnessLifecycle --------------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

(***************************************************************************)
(* High-level formal specification of the mcness autonomous cycle lifecycle *)
(* Models: HFSM state transitions, cycle lock acquisition/recovery,        *)
(* candidate admission filtering (L1 non-tampering), and resource caps.    *)
(***************************************************************************)

CONSTANTS
    MaxPatchesPerCycle,  \* Bound on admitted candidate patches per cycle
    MaxSignals           \* Max mock signals available in backlog

VARIABLES
    macroState,          \* Current MacroState: "IDLE", "READING_LEDGER", "EVALUATING_BASELINE", "RECOVERING", "PROCESSING_QUEUE", "FINALIZING"
    microState,          \* Current MicroState: "NONE", "SYNTHESIZING", "ADMITTING", "RUNTIME_VERIFYING", "GATING", "APPLYING", "DEPLOYING"
    cycleLockHeld,       \* BOOLEAN: TRUE if cycle.lock is held on disk
    cyclePidAlive,       \* BOOLEAN: TRUE if process holding lock is alive
    patchesApplied,      \* NAT: Count of patches applied in current cycle
    currentCandidateL1,  \* BOOLEAN: TRUE if active candidate attempts to mutate L1
    signalsProcessed     \* NAT: Count of signals consumed

vars == <<macroState, microState, cycleLockHeld, cyclePidAlive, patchesApplied, currentCandidateL1, signalsProcessed>>

MacroStates == {"IDLE", "READING_LEDGER", "EVALUATING_BASELINE", "RECOVERING", "PROCESSING_QUEUE", "FINALIZING"}
MicroStates == {"NONE", "SYNTHESIZING", "ADMITTING", "RUNTIME_VERIFYING", "GATING", "APPLYING", "DEPLOYING"}

(***************************************************************************)
(* Initial State                                                           *)
(***************************************************************************)
Init ==
    /\ macroState = "IDLE"
    /\ microState = "NONE"
    /\ cycleLockHeld = FALSE
    /\ cyclePidAlive = FALSE
    /\ patchesApplied = 0
    /\ currentCandidateL1 = FALSE
    /\ signalsProcessed = 0

(***************************************************************************)
(* Actions                                                                 *)
(***************************************************************************)

\* Normal start: acquire cycle lock when no lock exists
StartCycle ==
    /\ macroState = "IDLE"
    /\ cycleLockHeld = FALSE
    /\ cycleLockHeld' = TRUE
    /\ cyclePidAlive' = TRUE
    /\ macroState' = "READING_LEDGER"
    /\ microState' = "NONE"
    /\ patchesApplied' = 0
    /\ UNCHANGED <<currentCandidateL1, signalsProcessed>>

\* Crash recovery: if a lock exists on disk but process is dead, steal/heal lock
RecoverDeadProcess ==
    /\ macroState = "IDLE"
    /\ cycleLockHeld = TRUE
    /\ cyclePidAlive = FALSE
    /\ macroState' = "RECOVERING"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, patchesApplied, currentCandidateL1, signalsProcessed>>

CompleteRecovery ==
    /\ macroState = "RECOVERING"
    /\ cycleLockHeld' = FALSE
    /\ macroState' = "IDLE"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cyclePidAlive, patchesApplied, currentCandidateL1, signalsProcessed>>

\* Unexpected crash at any working state (SIGKILL / OOM)
\* Only simulate crash if not already crashed
SimulateProcessCrash ==
    /\ macroState # "IDLE"
    /\ macroState # "RECOVERING"
    /\ cyclePidAlive = TRUE
    /\ cyclePidAlive' = FALSE
    /\ macroState' = "IDLE"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, patchesApplied, currentCandidateL1, signalsProcessed>>

ReadLedgerAndEvaluateBaseline ==
    /\ macroState = "READING_LEDGER"
    /\ cyclePidAlive = TRUE
    /\ macroState' = "EVALUATING_BASELINE"
    /\ UNCHANGED <<microState, cycleLockHeld, cyclePidAlive, patchesApplied, currentCandidateL1, signalsProcessed>>

StartProcessingQueue ==
    /\ macroState = "EVALUATING_BASELINE"
    /\ cyclePidAlive = TRUE
    /\ macroState' = "PROCESSING_QUEUE"
    /\ microState' = "SYNTHESIZING"
    /\ currentCandidateL1' = FALSE
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, patchesApplied, signalsProcessed>>

SynthesizeCandidate ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "SYNTHESIZING"
    /\ signalsProcessed < MaxSignals
    /\ patchesApplied < MaxPatchesPerCycle
    /\ cyclePidAlive = TRUE
    /\ \E isL1 \in {TRUE, FALSE}:
        /\ currentCandidateL1' = isL1
        /\ microState' = "ADMITTING"
        /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, patchesApplied, signalsProcessed>>

AdmitCandidateAction ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "ADMITTING"
    /\ cyclePidAlive = TRUE
    /\ IF currentCandidateL1 = TRUE \/ patchesApplied >= MaxPatchesPerCycle
       THEN \* Rejected or capped: skip to next candidate or end queue
            /\ microState' = "SYNTHESIZING"
            /\ signalsProcessed' = signalsProcessed + 1
            /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, patchesApplied, currentCandidateL1>>
       ELSE \* Admitted: proceed to runtime verification
            /\ microState' = "RUNTIME_VERIFYING"
            /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, patchesApplied, currentCandidateL1, signalsProcessed>>

RuntimeVerifyAction ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "RUNTIME_VERIFYING"
    /\ cyclePidAlive = TRUE
    /\ \E passesSmoke \in {TRUE, FALSE}:
        /\ IF passesSmoke
           THEN /\ microState' = "GATING"
                /\ UNCHANGED <<signalsProcessed>>
           ELSE /\ microState' = "SYNTHESIZING"
                /\ signalsProcessed' = signalsProcessed + 1
        /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, patchesApplied, currentCandidateL1>>

GateEvaluateAction ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "GATING"
    /\ cyclePidAlive = TRUE
    /\ \E passesGate \in {TRUE, FALSE}:
        /\ IF passesGate
           THEN /\ microState' = "APPLYING"
                /\ UNCHANGED <<signalsProcessed>>
           ELSE /\ microState' = "SYNTHESIZING"
                /\ signalsProcessed' = signalsProcessed + 1
        /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, patchesApplied, currentCandidateL1>>

ApplyPatchAction ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "APPLYING"
    /\ cyclePidAlive = TRUE
    /\ microState' = "DEPLOYING"
    /\ patchesApplied' = patchesApplied + 1
    /\ signalsProcessed' = signalsProcessed + 1
    /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, currentCandidateL1>>

DeployPatchAction ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ microState = "DEPLOYING"
    /\ cyclePidAlive = TRUE
    /\ microState' = "SYNTHESIZING"
    /\ UNCHANGED <<macroState, cycleLockHeld, cyclePidAlive, patchesApplied, currentCandidateL1, signalsProcessed>>

FinishProcessingQueue ==
    /\ macroState = "PROCESSING_QUEUE"
    /\ (signalsProcessed >= MaxSignals \/ patchesApplied >= MaxPatchesPerCycle)
    /\ cyclePidAlive = TRUE
    /\ macroState' = "FINALIZING"
    /\ microState' = "NONE"
    /\ UNCHANGED <<cycleLockHeld, cyclePidAlive, patchesApplied, currentCandidateL1, signalsProcessed>>

FinalizeAndReleaseLock ==
    /\ macroState = "FINALIZING"
    /\ cyclePidAlive = TRUE
    /\ macroState' = "IDLE"
    /\ microState' = "NONE"
    /\ cycleLockHeld' = FALSE
    /\ cyclePidAlive' = FALSE
    /\ UNCHANGED <<patchesApplied, currentCandidateL1, signalsProcessed>>

(***************************************************************************)
(* Next State Relation                                                     *)
(***************************************************************************)
Next ==
    \/ StartCycle
    \/ RecoverDeadProcess
    \/ CompleteRecovery
    \/ SimulateProcessCrash
    \/ ReadLedgerAndEvaluateBaseline
    \/ StartProcessingQueue
    \/ SynthesizeCandidate
    \/ AdmitCandidateAction
    \/ RuntimeVerifyAction
    \/ GateEvaluateAction
    \/ ApplyPatchAction
    \/ DeployPatchAction
    \/ FinishProcessingQueue
    \/ FinalizeAndReleaseLock

(***************************************************************************)
(* Invariants (The Constitutional Laws)                                    *)
(***************************************************************************)

\* Invariant 1: Type OK
TypeOK ==
    /\ macroState \in MacroStates
    /\ microState \in MicroStates
    /\ cycleLockHeld \in BOOLEAN
    /\ cyclePidAlive \in BOOLEAN
    /\ patchesApplied \in Nat
    /\ currentCandidateL1 \in BOOLEAN
    /\ signalsProcessed \in Nat

\* Invariant 2: L1 Constitution Non-Tampering
\* If a candidate is being applied or deployed, it must NEVER be an L1 candidate.
L1NonTampering ==
    (microState \in {"APPLYING", "DEPLOYING"}) => (currentCandidateL1 = FALSE)

\* Invariant 3: Bounded Patches Per Cycle
\* Patches applied in a single cycle can never exceed the constitutional ceiling.
BoundedCaps ==
    patchesApplied <= MaxPatchesPerCycle

\* Invariant 4: Mutual Exclusion Consistency
\* When working (not IDLE/RECOVERING), lock must be held and process must be alive.
LockConsistency ==
    (macroState \in {"READING_LEDGER", "EVALUATING_BASELINE", "PROCESSING_QUEUE", "FINALIZING"}) =>
    (cycleLockHeld = TRUE /\ cyclePidAlive = TRUE)

=============================================================================
