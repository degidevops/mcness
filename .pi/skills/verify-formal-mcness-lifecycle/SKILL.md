---
name: verify-formal-mcness-lifecycle
description: "Verify the mcness durable evolution lifecycle model with TLA+ and TLC: L1 non-tampering, bounded caps, owner approval envelope gate, crash-resume consistency, and no duplicate publish/deploy side effects."
disable-model-invocation: true
---

# Formal Verification: mcness Durable Lifecycle

This project-local skill formally verifies the durable phase machine, owner approval gate, caps, crash/resume behavior, and idempotent side effects of the `mcness` self-evolving harness.

## Target Property and Harm

- **Property**: No candidate targeting Layer 1 (Constitution / Enforcement) can reach gate/apply/publish; envelope-increasing changes require owner approval; applied patches never exceed the per-cycle candidate cap; a crash between phases resumes without duplicating a PR or deploy; and no phase reaches a terminal state with an inconsistent approval/change combination.
- **Harm**: An L1 patch grants self-authority; a missing approval gate lets the agent bypass the owner; a cap bypass allows unbounded patches; a crash after publish can open duplicate PRs or deploy an unmerged patch.

## Model Location & Tooling

- **TLA+ Spec**: `evolution/constitution/formal/McnessLifecycle.tla`
- **Config**: `evolution/constitution/formal/McnessLifecycle.cfg`
- **View Module**: `evolution/constitution/formal/view.js`
- **Checker**: TLC2 (`tla2tools.jar`, OpenJDK)
- **Covered Files**:
  - `evolution/engine/tasks/trigger.ts` (due evaluation and cycle trigger)
  - `evolution/engine/tasks/cycle.ts` (durable `propose → admit → bench → gate → apply → publish → deploy → prune` chain)
  - `evolution/builder/enforce/admit.ts` (policy, caps, audit, envelope classification)
  - `evolution/builder/enforce/gate.ts`, `worktree-gate.ts`, `apply.ts`, `publish.ts`, `deploy.ts`, `prune.ts`
  - `evolution/constitution/caps.yaml` (hard caps)

## Checks and Bounds

- **Invariants** (in `McnessLifecycle.cfg`): `TypeOK`, `L1NonTampering`, `BoundedCaps`, `ApprovalGate`, `NoDuplicateSideEffects`, `CrashResumeConsistent`. TLC also checks deadlock freedom.
- **Constants / bounds**: `MaxCandidatesPerCycle = 2`, `MaxClusters = 3`; the real owner cap in `caps.yaml` is `max_candidate_patches: 100`.
- **Model assumptions**:
  - Change kinds are `None`, `Docs`, `EnvelopeIncrease`; only `EnvelopeIncrease` requires owner approval, and approval can arrive or be rejected before admission.
  - Gate, smoke, apply, publish, and deploy outcomes are abstract booleans; git/PR internals are not modeled.
  - `prOpened` and `deployCount` are idempotency counters: publish/deploy transitions never increment the same counter twice for one candidate.
  - Crash transitions leave durable phase state intact; resume transitions continue from the committed phase with the same approval/counters.
  - Caps are abstracted to per-cycle candidate bounds; daily/token/wall-time history counters are not modeled.

## How to Run Verification

```bash
node --test evolution/bench/test/formal.test.ts
```

Or directly:

```bash
cd evolution/constitution/formal
java -cp /data/data/com.termux/files/home/tla/tla2tools.jar tlc2.TLC -nowarning McnessLifecycle.tla
```

## What the Model Covers

- Normal durable flow: poll → reflect → cluster → propose → approval (if envelope-increasing) → admit → gate → apply → publish → deploy → prune.
- L1 candidates are rejected at admission and never reach gate/apply.
- Cap deferral bounds proposals/patches per cycle.
- Crash at any working phase resumes without duplicating publish or deploy side effects.
- Envelope-increasing changes without owner approval cannot proceed.

## Distinguishing Real Bugs from Model Drift

- **Model Drift**: A new durable phase, approval rule, cap, or publish/deploy step appears in `tasks/cycle.ts` or `enforce/*` without matching `McnessLifecycle.tla`.
- **Real Bug**: TLC reports an invariant violation or deadlock that matches the TypeScript code; replay the trace against `tasks/cycle.ts` and `enforce/*`.

## Not Covered / Known Gaps

- Real git/PR network failures, retry timing, and rollback internals are abstracted to boolean outcomes.
- Daily/weekly/token/wall-time caps and history joins are not modeled as counters.
- Model routing/synthesis quality and smoke/benchmark internals are abstracted.
- SQLite transaction semantics are assumed atomic; disk failure modes are not modeled.
