---
name: verify-formal-mcness-lifecycle
description: "Verify the mcness autonomous evolution lifecycle model with TLA+ and TLC model checker. Checks for deadlock freedom, L1 non-tampering, bounded per-cycle admission caps, lock consistency, and crash self-healing."
disable-model-invocation: true
---

# Formal Verification: mcness Autonomous Lifecycle

This project-local skill formally verifies the HFSM state transitions, cycle lock ownership, crash/abort recovery, candidate admission, and constitutional layer boundary of the `mcness` self-evolving harness.

## Target Property and Harm

- **Property**: A live cycle in a working macro state must hold `cycle.lock`; a crashed or aborted cycle must always have a recovery path from its stale snapshot/lock; patches applied in one cycle must never exceed the per-cycle candidate cap; and no candidate that targets Layer 1 (Constitution / Enforcement) may reach `APPLYING` or `DEPLOYING`.
- **Harm**: A lock/snapshot deadlock freezes autonomous evolution permanently. An applied L1 patch lets an agent grant itself owner-only authority. A cap bypass allows unbounded patches in one cycle. An unrecovered stale snapshot can leave the harness permanently stuck before the next cycle.

## Model Location & Tooling

- **TLA+ Spec**: `evolution/constitution/formal/McnessLifecycle.tla`
- **Config**: `evolution/constitution/formal/McnessLifecycle.cfg`
- **View Module**: `evolution/constitution/formal/view.js`
- **Checker**: TLC2 (TLA+ Model Checker, OpenJDK 25+, `tla2tools.jar`)
- **Covered Files**:
  - `evolution/builder/statechart.ts` (state unions, snapshot read/write, stale snapshot recovery)
  - `evolution/builder/run-cycle.ts` (macro/micro transitions, cap gates, admission loop, apply/deploy/recovery branches)
  - `evolution/builder/watch-core.ts` (lock helpers and trigger evaluation)
  - `evolution/builder/watch.ts` (cycle lock invocation, finally lock release, error path)
  - `evolution/builder/enforce/admit.ts` (policy rejection, cap deferral, audit)
  - `evolution/builder/enforce/gate.ts` (gate decision inside `GATING`)
  - `evolution/builder/enforce/worktree-gate.ts` (isolated gate call)
  - `evolution/builder/enforce/apply.ts` (apply success/failure inside `APPLYING`)
  - `evolution/builder/enforce/deploy.ts` (deploy success/failure inside `DEPLOYING`)
- **Last Synced Commit**: `c655888` (checked against working tree on 2026-12-30; HEAD is `c655888` with uncommitted changes in covered files: `statechart.ts`, `run-cycle.ts`, `watch-core.ts`, `watch.ts`, `admit.ts`, `worktree-gate.ts`, `apply.ts`, `deploy.ts`)

## Checks and Bounds

- **Invariants** (in `McnessLifecycle.cfg`): `TypeOK`, `L1NonTampering`, `BoundedCaps`, `LockConsistency`. TLC also checks deadlock freedom automatically (reported by `statechart` as `NoDeadlock`).
- **Constants / bounds**: `MaxCandidatesPerCycle = 2`, `MaxClusters = 3` are small model-checking bounds. The real owner cap in `evolution/constitution/caps.yaml` is `max_candidate_patches: 100`, loaded by `admit.ts`; the model checks the admission logic for the configured bound. `MaxClusters` bounds the qualifying-cluster loop for finite BFS and has no literal TypeScript counterpart.
- **Model assumptions**:
  - The watcher runs in apply mode (`dryRun=false`, the default). The `--dry-run` path is omitted: it skips all snapshot writes and skips gate/apply even for admitted candidates.
  - For every qualifying cluster, `synthesizer.synthesize()` (or the deterministic heuristic fallback in `run-cycle.ts`) returns a non-null proposal; the `if (!proposal) continue` path is omitted.
  - Gate, smoke, apply, and deploy outcomes are abstract nondeterministic booleans; validation/smoke internals and git/deploy mechanics are not modeled. `applyPatchCommit` succeeded (`APPLYING -> DEPLOYING`) does not increment `patchesApplied`; `DeployPatchAction` models `deployCandidate` success (`COMPLETED`, `patchesApplied + 1`) or failure (`REJECTED`, rollback in code, count unchanged). Deploy failure does not leave a stale HFSM snapshot.
  - `caps.yaml` caps are loaded by `admit.ts` and `run-cycle.ts`: per-cycle candidate cap, daily cycle cap, minimum gap, weekly applied patches, weekly tokens, per-cycle tokens, and wall time. TLA models only the per-cycle candidate cap (`MaxCandidatesPerCycle`) and the cluster-loop bound (`MaxClusters`); the other caps and their history computed by `cycle-log.ts`/`last-known-good.json` are not modeled as counters. Early returns on daily cycle cap or min-gap are represented by `SkipCycleAtEntry` / `SkipStaleCycleAtEntry` as unconstrained transitions (whenever their preconditions hold), not tied to actual cycle history.
  - `run-cycle.ts` checks daily-cycle/min-gap gates before `recoverFromCrashIfNeeded`; `SkipStaleCycleAtEntry` models that early return overwriting a stale non-`IDLE` snapshot to `FINALIZING`/`IDLE` (the `finally` block).
  - Baseline recovery is abstracted: after `RECOVERING`, `CompleteRecovery` models a refreshed baseline passing (`PROCESSING_QUEUE`); `AbortAfterFailedRecovery` models a still-regressing baseline returning to `FINALIZING`/`IDLE`; whether `executeRollback` actually reverted anything is not modeled.
  - `admit.ts` runs `validateCandidatePolicy` before checking caps. `candidateTouchesL1` abstracts policy rejection: `target_layer === "L1"`, forbidden `evolution/constitution/` and `evolution/builder/enforce/` change paths, and other `validateCandidatePolicy` failures (unsafe/invalid path, `.git` metadata, L2 modify/delete, L3 touching L2, unsupported action, missing content). Path normalization/traversal is not modeled. After policy passes, `run-cycle.ts` passes `patchesAttemptedThisCycle = proposalsGenerated - 1`, so the per-cycle cap defers when `proposalsGenerated > MaxCandidatesPerCycle`.
  - `CRASH_RECOVERED` and `RUNTIME_VERIFYING` are declared in `statechart.ts` but no current transition writes them; they remain in the `TypeOK` sets so a future writer is caught as drift.
  - Snapshot merge semantics (`writeStateSnapshot` retains `current_candidate_id`/`started_at`) and PID reuse are abstracted; same-process recovery after a caught exception is modeled by `AbortCycleReleasesLock` + `RecoverStaleSnapshot`. Exceptions inside `runEvolutionCycle` are caught and its `finally` writes `FINALIZING`/`IDLE`; an exception escaping to `watch.ts` releases `cycle.lock` without finalizing the snapshot, which `AbortCycleReleasesLock` models. Snapshot write errors propagate in code but are not separately modeled.
  - Lock contention between concurrent processes is not interleaved; the model covers one cycle owner plus stale-lock/stale-snapshot recovery.
  - `run-cycle.ts` also reads `computeCycleHistoryState`/`readAppliedSignatures` (`cycle-log.ts`, `last-known-good.json`) and pre-filters clusters by previously applied signatures; that history join and filtering are not modeled.

## How to Run Verification

### 1. Run TLC Directly
```bash
cd evolution/constitution/formal
java -cp /data/data/com.termux/files/home/tla/tla2tools.jar tlc2.TLC -nowarning McnessLifecycle.tla
```

### 2. Generate Statechart Diagram
The command refuses a non-empty output folder; use a fresh temp folder.
```bash
OUT=$(mktemp -d "$HOME/tmp/statechart-XXXXXX")
TMPDIR=$HOME/tmp TLA2TOOLS=/data/data/com.termux/files/home/tla/tla2tools.jar JAVA=$(command -v java) \
  node ~/.pi/agent/skills/statechart/scripts/statechart.ts \
  evolution/constitution/formal/McnessLifecycle.tla \
  --config evolution/constitution/formal/McnessLifecycle.cfg \
  --view evolution/constitution/formal/view.js \
  --out "$OUT"
```
It writes `chart.mmd`, `report.md` (including `NoDeadlock`), and `tlc.out`.

## What the Model Covers

- **Normal flow**: `StartCycle` → `ReadLedgerAndEvaluateBaseline` → `StartProcessingQueue` → loop (`EnterSynthesizing` → `SynthesizeCandidate` → `AdmitCandidateAction` → `GateEvaluateAction` → `ApplyPatchAction` → `DeployPatchAction`) → `FinishProcessingQueue` → `FinishFinalizing` → `ReleaseCycleLock`.
- **Entry cap gates**: `SkipCycleAtEntry` models `run-cycle.ts` returning early on daily cycle cap/min gap from an `IDLE` snapshot; `SkipStaleCycleAtEntry` models the same early return overwriting a stale non-`IDLE` snapshot to `FINALIZING`/`IDLE`.
- **Admission control**: `AdmitCandidateAction` rejects policy/L1 candidates first, then defers when `proposalsGenerated > MaxCandidatesPerCycle` (caller passes `patchesAttemptedThisCycle = proposalsGenerated - 1`), and otherwise enters `GATING`.
- **Baseline recovery**: `EVALUATING_BASELINE` branches into `RECOVERING` (`RecoverBaselineRegression`) or `PROCESSING_QUEUE`; `CompleteRecovery` joins back to `PROCESSING_QUEUE`, while `AbortAfterFailedRecovery` goes to `FINALIZING` (then `IDLE`).
- **Apply/deploy outcomes**: `ApplyPatchAction` success goes to `DEPLOYING`, failure to `REJECTED`; `DeployPatchAction` success goes to `COMPLETED` and increments `patchesApplied`, failure goes to `REJECTED` without incrementing.
- **Crash / abort recovery**: `SimulateProcessCrash` leaves the stale snapshot and lock with `cyclePidAlive=false`; `AbortCycleReleasesLock` models `watch.ts` catching an error and releasing `cycle.lock`; `RecoverStaleSnapshot` heals a non-IDLE snapshot, then `BeginCycleAfterRecovery` enters `READING_LEDGER`.
- **Caps invariant**: `BoundedCaps` checks both `patchesApplied <= MaxCandidatesPerCycle` and `proposalsGenerated <= MaxClusters` even though the cluster loop continues deferring after the admission cap is reached.
- **Lock consistency**: `LockConsistency` checks any live process in a working macro state holds `cycle.lock`; dead-process stale snapshots are permitted because recovery heals them.

## Distinguishing Real Bugs from Model Drift

- **Model Drift**: A new macro/micro state, transition, or cap rule appears in `statechart.ts`, `run-cycle.ts`, `watch.ts`, or `enforce/*` without matching `McnessLifecycle.tla`; a state is added to the unions; a cap constant/check is renamed or moved; admission check ordering changes; or apply/deploy counter timing changes. Also if the code changes which function owns lock release or recovery.
- **Real Bug**: TLC reports an `Invariant Violation` or `Deadlock` on a description that matches the code. Replay each step against the TypeScript code: e.g., an L1 candidate reaching `APPLYING`, a live working macro state without `cycle.lock`/recovery, or `patchesApplied` exceeding the configured cap.
- **Break checks after model edits**: confirm each invariant can still fail, then restore: (1) change the L1 branch's `REJECTED` to `GATING` in `AdmitCandidateAction`; (2) change `patchesApplied + 1` in `DeployPatchAction` to `+ 3`; (3) in `ReadLedgerAndEvaluateBaseline`, add `/\ cycleLockHeld' = FALSE` and remove `cycleLockHeld` from its `UNCHANGED` tuple; (4) set `Init.microState = "BOGUS"`. TLC must report `L1NonTampering`, `BoundedCaps`, `LockConsistency`, and `TypeOK` respectively.

## Not Covered / Known Gaps

- **Weekly/daily/token/wall-time caps**: implemented in `run-cycle.ts`/`admit.ts` via `cycle-log.ts` and `last-known-good.json` history, but their counters, thresholds, and history joins are not modeled in TLA. Only abstract entry skip transitions exist; the model does not prove those cap calculations are correct.
- **Dry-run lifecycle**: `run-cycle.ts` with `dryRun=true` skips all snapshot writes and skips gate/apply even for admitted candidates; omitted.
- **Synthesizer null return**: the deterministic heuristic fallback returns a proposal for qualifying clusters; the null-continue path is omitted.
- **Gate and rollback internals**: artifact validation, smoke test, benchmark comparison, git worktree handling, commit/LKG rollback atomicity, rollback failure, and deploy mirroring/dstack sync errors are abstracted to boolean outcomes or omitted. `DeployPatchAction` failure state is modeled; rollback internals are not.
- **Concurrent lock races**: TOCTOU in `acquireLock` (exists/read/unlink/open) is not interleaved; only stale lock ownership is modeled.
- **Artifact path checks**: `admit.ts` policy validation beyond the L1 abstraction (unsafe path normalization/`..` traversal, git metadata, L2 add-only, invalid actions/content) is not modeled.
- **Exception paths**: exceptions caught inside `runEvolutionCycle` flow to its `finally` (`FINALIZING`/`IDLE`) and are not separately modeled; `AbortCycleReleasesLock` covers only errors escaping to `watch.ts`. Snapshot write errors in `finally` are not modeled.
- **Statechart snapshot/PID semantics**: snapshot merge details and PID reuse are abstracted; `CRASH_RECOVERED` and `RUNTIME_VERIFYING` remain declared but unused.
- **Proposal history filtering**: `readAppliedSignatures` / `computeCycleHistoryState` history joins and duplicate-cluster filtering are not modeled.
