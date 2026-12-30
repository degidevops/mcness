# Feature: HFSM Statechart Lifecycle & Crash Recovery

Implements a Hierarchical Finite State Machine managing the evolution cycle lifecycle, persisting state snapshots to `evolution/reports/cycle-state.json`, and performing dead PID self-healing.

## Sub-features
- **Macro & Micro States**:
  - Macro: `IDLE`, `READING_LEDGER`, `EVALUATING_BASELINE`, `RECOVERING`, `CRASH_RECOVERED` (declared, not currently written by `run-cycle.ts`), `PROCESSING_QUEUE`, `FINALIZING`.
  - Micro: `NONE`, `SYNTHESIZING`, `ADMITTING`, `RUNTIME_VERIFYING`, `GATING`, `APPLYING`, `DEPLOYING`, `COMPLETED`, `REJECTED`, `DEFERRED`.
- **State persistence**: Writes a merged JSON snapshot with `updated_at` on state changes to `evolution/reports/cycle-state.json`; write errors propagate (read/parse errors fall back to an `IDLE`/`NONE` snapshot).
- **Dead PID Crash Recovery**: Probes the snapshot PID with `process.kill(pid, 0)`. If the snapshot is non-`IDLE` and the PID is dead, resets state to `IDLE`/`NONE` with a recovery note (`Working tree preserved for inspection.`); it does NOT run `git reset` or `git clean`. An alive PID (including the current process) leaves the snapshot untouched.
- **Formal Verification**: TLA+ specification at `evolution/constitution/formal/McnessLifecycle.tla` with config `McnessLifecycle.cfg` declaring four invariants (`TypeOK`, `L1NonTampering`, `BoundedCaps`, `LockConsistency`); TLC also checks deadlock freedom.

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
2. Formal TLC model checker reports no error for the 4 named invariants (`TypeOK`, `L1NonTampering`, `BoundedCaps`, `LockConsistency`) and no deadlock. If `tla2tools.jar` is absent the formal test skips and must be reported as skipped.

## Gotchas
- `recoverFromCrashIfNeeded()` preserves the working tree and only resets the state snapshot to `IDLE`/`NONE` with a note; it performs no `git reset`/`git clean`. Tests use an impossible PID (`9999999`).
- An `IDLE` snapshot or a snapshot whose PID is still alive (including the current process PID) is not recovered.
