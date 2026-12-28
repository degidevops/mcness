---
name: verify-formal-mcness-lifecycle
description: "Verify the mcness autonomous evolution lifecycle model with TLA+ and TLC model checker. Checks for deadlock freedom, L1 non-tampering, bounded resource caps, and crash self-healing."
disable-model-invocation: true
---

# Formal Verification: mcness Autonomous Lifecycle

This project-local skill formally verifies the state transitions, lock acquisition, crash recovery, and constitutional layer boundaries of the `mcness` self-evolving harness.

## Target Property and Harm

- **Property**: The autonomous cycle must never deadlock on an unrecovered dead-PID lock, must never exceed configured candidate caps, and must strictly reject any patch candidate that attempts to mutate Layer 1 (Constitution / Enforcement).
- **Harm**: If a lock deadlocks, autonomous evolution freezes permanently. If an L1 patch is applied, an agent grants itself arbitrary authority without constitutional oversight.

## Model Location & Tooling

- **TLA+ Spec**: `evolution/constitution/formal/McnessLifecycle.tla`
- **Config**: `evolution/constitution/formal/McnessLifecycle.cfg`
- **View Module**: `evolution/constitution/formal/view.js`
- **Checker**: TLC2 (TLA+ Model Checker, OpenJDK 25+, `tla2tools.jar`)
- **Covered Files**:
  - `evolution/builder/statechart.ts`
  - `evolution/builder/run-cycle.ts`
  - `evolution/builder/watch-core.ts`
  - `evolution/builder/enforce/admit.ts`
  - `evolution/builder/enforce/worktree-gate.ts`
  - `evolution/builder/enforce/deploy.ts`
- **Last Synced Commit**: `499a764`

## How to Run Verification

### 1. Run TLC Directly
```bash
cd evolution/constitution/formal
java -cp /data/data/com.termux/files/home/tla/tla2tools.jar tlc2.TLC McnessLifecycle.tla
```

### 2. Generate Statechart Diagram
```bash
TMPDIR=$HOME/tmp TLA2TOOLS=/data/data/com.termux/files/home/tla/tla2tools.jar JAVA=$(command -v java) \
  node ~/.pi/agent/skills/statechart/scripts/statechart.ts \
  evolution/constitution/formal/McnessLifecycle.tla \
  --config evolution/constitution/formal/McnessLifecycle.cfg \
  --view evolution/constitution/formal/view.js \
  --out $HOME/tmp/statechart-out
```

## Distinguishing Real Bugs from Model Drift

- **Model Drift**: If the TypeScript code in `statechart.ts` introduces a new MacroState or MicroState not declared in `MacroStates` / `MicroStates` sets in `McnessLifecycle.tla`.
- **Real Bug**: If TLC reports an `Invariant Violation` or `Deadlock`, it indicates an unhandled crash transition or a path where an admitted candidate bypasses the L1 check.
