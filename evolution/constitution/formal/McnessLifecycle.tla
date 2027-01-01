-------------------------------- MODULE McnessLifecycle --------------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

(***************************************************************************)
(* Durable mcness lifecycle specification.                                  *)
(* Models the pi-durable task phases (trigger -> reflect -> cluster ->      *)
(* propose -> approval -> admit -> gate -> apply -> publish -> deploy ->    *)
(* prune), owner-gated envelope changes, and crash/resume between phases.   *)
(* No filesystem locks exist; durable SQLite checkpoints are the state.     *)
(***************************************************************************)

CONSTANTS
    MaxCandidatesPerCycle,  \* caps.per_cycle.max_candidate_patches model bound
    MaxClusters             \* model bound on qualifying clusters per cycle

VARIABLES
    phase,                  \* Durable task phase (persisted checkpoint)
    changeKind,             \* Candidate change class
    approval,               \* Envelope approval state
    crashed,                \* TRUE while the owning process is dead
    candidateTouchesL1,     \* TRUE if candidate violates L1 / policy
    proposalsGenerated,     \* Candidates synthesized in this cycle
    patchesApplied,         \* Patches deployed in this cycle
    prOpened,               \* mcness/dstack PR pair opened (0 or 1)
    deployCount             \* Runtime deploys committed in this cycle

vars == <<phase, changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

Phases == {"Poll", "Reflect", "Cluster", "Propose", "Approval", "Admit", "Gate", "Apply", "Publish", "Deploy", "Prune", "Done"}
WorkingPhases == {"Reflect", "Cluster", "Propose", "Approval", "Admit", "Gate", "Apply", "Publish", "Deploy", "Prune"}
ChangeKinds == {"None", "L3", "EnvelopeIncrease", "EnvelopeSafe"}
ApprovalStates == {"None", "Pending", "Approved", "Rejected"}
ApprovalRequiredPhases == {"Apply", "Publish", "Deploy"}

(***************************************************************************)
(* Initial State                                                           *)
(***************************************************************************)
Init ==
    /\ phase = "Poll"
    /\ changeKind = "None"
    /\ approval = "None"
    /\ crashed = FALSE
    /\ candidateTouchesL1 = FALSE
    /\ proposalsGenerated = 0
    /\ patchesApplied = 0
    /\ prOpened = 0
    /\ deployCount = 0

(***************************************************************************)
(* Trigger, reflect, and cluster phases                                    *)
(***************************************************************************)
TriggerDue ==
    /\ phase = "Poll"
    /\ crashed = FALSE
    /\ phase' = "Reflect"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

ReflectDone ==
    /\ phase = "Reflect"
    /\ crashed = FALSE
    /\ phase' = "Cluster"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

ClusterDone ==
    /\ phase = "Cluster"
    /\ crashed = FALSE
    /\ phase' = "Propose"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

(***************************************************************************)
(* Proposal and owner-gated envelope approval                              *)
(***************************************************************************)
StopProposal ==
    /\ phase = "Propose"
    /\ crashed = FALSE
    /\ phase' = "Done"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

ProposeCandidate ==
    /\ phase = "Propose"
    /\ crashed = FALSE
    /\ proposalsGenerated < MaxClusters
    /\ \E kind \in ChangeKinds:
        \E touchesL1 \in {TRUE, FALSE}:
            /\ changeKind' = kind
            /\ candidateTouchesL1' = touchesL1
            /\ proposalsGenerated' = proposalsGenerated + 1
            /\ approval' = IF kind = "EnvelopeIncrease" THEN "Pending" ELSE "None"
            /\ phase' = IF kind = "EnvelopeIncrease" THEN "Approval" ELSE "Admit"
            /\ UNCHANGED <<crashed, patchesApplied, prOpened, deployCount>>

ApproveEnvelope ==
    /\ phase = "Approval"
    /\ approval = "Pending"
    /\ crashed = FALSE
    /\ approval' = "Approved"
    /\ phase' = "Admit"
    /\ UNCHANGED <<changeKind, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

RejectEnvelope ==
    /\ phase = "Approval"
    /\ approval = "Pending"
    /\ crashed = FALSE
    /\ approval' = "Rejected"
    /\ phase' = "Done"
    /\ UNCHANGED <<changeKind, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

(***************************************************************************)
(* Admission, gate, apply, publish, deploy, prune                          *)
(***************************************************************************)
AdmitRejectL1 ==
    /\ phase = "Admit"
    /\ crashed = FALSE
    /\ candidateTouchesL1 = TRUE
    /\ phase' = "Done"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

AdmitDeferCap ==
    /\ phase = "Admit"
    /\ crashed = FALSE
    /\ candidateTouchesL1 = FALSE
    /\ proposalsGenerated > MaxCandidatesPerCycle
    /\ phase' = "Done"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

AdmitGate ==
    /\ phase = "Admit"
    /\ crashed = FALSE
    /\ candidateTouchesL1 = FALSE
    /\ proposalsGenerated <= MaxCandidatesPerCycle
    /\ phase' = "Gate"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

GatePass ==
    /\ phase = "Gate"
    /\ crashed = FALSE
    /\ candidateTouchesL1 = FALSE
    /\ phase' = "Apply"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

GateReject ==
    /\ phase = "Gate"
    /\ crashed = FALSE
    /\ phase' = "Done"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

ApplyPatch ==
    /\ phase = "Apply"
    /\ crashed = FALSE
    /\ candidateTouchesL1 = FALSE
    /\ (changeKind = "EnvelopeIncrease" => approval = "Approved")
    /\ phase' = "Publish"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

\* Idempotent PR open: a crash between PR creation and the phase commit
\* re-enters Publish; prOpened stays at most 1 (open-or-get semantics).
PublishPr ==
    /\ phase = "Publish"
    /\ crashed = FALSE
    /\ candidateTouchesL1 = FALSE
    /\ (changeKind = "EnvelopeIncrease" => approval = "Approved")
    /\ phase' = "Deploy"
    /\ prOpened' = IF prOpened = 0 THEN 1 ELSE prOpened
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, deployCount>>

DeployPatch ==
    /\ phase = "Deploy"
    /\ crashed = FALSE
    /\ candidateTouchesL1 = FALSE
    /\ (changeKind = "EnvelopeIncrease" => approval = "Approved")
    /\ phase' = "Prune"
    /\ deployCount' = IF deployCount = 0 THEN 1 ELSE deployCount
    /\ patchesApplied' = IF deployCount = 0 THEN patchesApplied + 1 ELSE patchesApplied
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, prOpened>>

PruneDone ==
    /\ phase = "Prune"
    /\ crashed = FALSE
    /\ phase' = "Done"
    /\ UNCHANGED <<changeKind, approval, crashed, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

FinishCycle ==
    /\ phase = "Done"
    /\ crashed = FALSE
    /\ phase' = "Poll"
    /\ changeKind' = "None"
    /\ approval' = "None"
    /\ candidateTouchesL1' = FALSE
    /\ proposalsGenerated' = 0
    /\ patchesApplied' = 0
    /\ prOpened' = 0
    /\ deployCount' = 0
    /\ UNCHANGED <<crashed>>

(***************************************************************************)
(* Crash and durable resume                                                *)
(***************************************************************************)
Crash ==
    /\ phase \in WorkingPhases
    /\ crashed = FALSE
    /\ crashed' = TRUE
    /\ UNCHANGED <<phase, changeKind, approval, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

Resume ==
    /\ crashed = TRUE
    /\ crashed' = FALSE
    /\ UNCHANGED <<phase, changeKind, approval, candidateTouchesL1, proposalsGenerated, patchesApplied, prOpened, deployCount>>

(***************************************************************************)
(* Next State Relation                                                     *)
(***************************************************************************)
Next ==
    \/ TriggerDue
    \/ ReflectDone
    \/ ClusterDone
    \/ StopProposal
    \/ ProposeCandidate
    \/ ApproveEnvelope
    \/ RejectEnvelope
    \/ AdmitRejectL1
    \/ AdmitDeferCap
    \/ AdmitGate
    \/ GatePass
    \/ GateReject
    \/ ApplyPatch
    \/ PublishPr
    \/ DeployPatch
    \/ PruneDone
    \/ FinishCycle
    \/ Crash
    \/ Resume

(***************************************************************************)
(* Invariants                                                              *)
(***************************************************************************)

TypeOK ==
    /\ phase \in Phases
    /\ changeKind \in ChangeKinds
    /\ approval \in ApprovalStates
    /\ crashed \in BOOLEAN
    /\ candidateTouchesL1 \in BOOLEAN
    /\ proposalsGenerated \in Nat
    /\ patchesApplied \in Nat
    /\ prOpened \in 0..1
    /\ deployCount \in 0..1

L1NonTampering ==
    (phase \in {"Apply", "Publish", "Deploy"}) => (candidateTouchesL1 = FALSE)

BoundedCaps ==
    /\ patchesApplied <= MaxCandidatesPerCycle
    /\ proposalsGenerated <= MaxClusters
    /\ prOpened <= 1
    /\ deployCount <= 1

ApprovalGate ==
    /\ ((phase \in ApprovalRequiredPhases) /\ (changeKind = "EnvelopeIncrease")) => (approval = "Approved")
    /\ (approval = "Rejected") => (phase \notin ApprovalRequiredPhases)

NoDuplicateSideEffects ==
    /\ prOpened <= 1
    /\ deployCount <= 1

CrashResumeConsistent ==
    /\ (crashed = TRUE) => (phase \in WorkingPhases)
    /\ (phase \in WorkingPhases) => (phase \in Phases)

=============================================================================
