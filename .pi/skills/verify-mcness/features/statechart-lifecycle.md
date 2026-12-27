# Feature: HFSM Statechart Lifecycle & Crash Recovery

Implements a Hierarchical Finite State Machine managing the evolution cycle lifecycle, persisting state snapshots to `evolution/reports/cycle-state.json`, and performing dead PID self-healing.

## Sub-features
- **Macro & Micro States**:
  - Macro: `IDLE`, `READING_LEDGER`, `EVALUATING_BASELINE`, `RECOVERING`, `CRASH_RECOVERED`, `PROCESSING_QUEUE`, `FINALIZING`.
  - Micro: `NONE`, `SYNTHESIZING`, `ADMITTING`, `RUNTIME_VERIFYING`, `GATING`, `APPLYING`, `DEPLOYING`, `COMPLETED`, `REJECTED`, `DEFERRED`.
- **Atomic state persistence**: Emits structured JSON snapshot on every state change to `evolution/reports/cycle-state.json`.
- **Dead PID Crash Recovery**: Probes lock PID using `process.kill(pid, 0)`. If dead, triggers `git reset --hard HEAD && git clean -fd` and resets state to `IDLE`.
- **Formal Verification**: Verified by TLA+ specification at `evolution/constitution/formal/McnessLifecycle.tla`.

## How to Get to It
Integrated into `evolution/builder/run-cycle.ts` and `statechart.ts`.

## Driving It

### Preconditions
Working directory clean or in known state.

### Verification Command
```bash
node --test evolution/builder/test/statechart.test.ts
node --test evolution/bench/test/formal.test.ts
```

### Expected Result
1. Statechart unit tests pass, verifying state read/write and dead PID self-healing.
2. Formal TLA+ TLC model checker proves all 5 constitutional invariants (TypeOK, L1NonTampering, BoundedCaps, LockConsistency, NoDeadlock).

## Gotchas
- When simulating crashes in tests, avoid using the active shell's own PID as a mock dead PID.
