# Formal TLA+ Durable Lifecycle

`evolution/constitution/formal/McnessLifecycle.tla` models durable phases, owner approval for envelope-increasing changes, crash/resume between phases, and idempotent publish/deploy side effects.

Invariants checked by TLC (`McnessLifecycle.cfg`):

- `TypeOK`
- `L1NonTampering`
- `BoundedCaps`
- `ApprovalGate`
- `NoDuplicateSideEffects`
- `CrashResumeConsistent`

## Verification

```bash
node --test evolution/bench/test/formal.test.ts
```

TLC must report `Model checking completed. No error has been found.` If `tla2tools.jar` is absent, the test skips and must be reported as skipped.
