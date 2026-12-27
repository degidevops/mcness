# Feature: Deterministic Benchmark Runner & Add-Only Evaluation

Evaluates system tasks across `suite/`, `replay/`, and `holdout/` directories, enforcing the constitutional invariant that benchmark tasks and anchors can never be removed or weakened.

## Sub-features
- **Multi-suite evaluation**: Collects and grades `suite-*.ts`, `grade-replay.ts`, and `grade-holdout.ts`.
- **L2 Add-Only Gate**: Guarantees through git diff tests and runtime admission control (`admit.ts`) that no task is deleted and no mandatory anchor is removed.
- **Worktree Isolation**: Capable of evaluating benchmarks in an isolated git worktree before any patch is merged.
- **Headless JSON reporting**: Emits machine-readable benchmark summary JSON to stdout.

## How to Get to It
Driven directly via the CLI script `evolution/builder/run-bench.ts` or via add-only invariant tests.

## Driving It

### Preconditions
Git repository clean or in valid state.

### Verification Command
```bash
node evolution/builder/run-bench.ts
node --test evolution/bench/test/add-only.test.ts
```

### Expected Result
1. Output JSON reports `pass_rate: 1` and `overall_score: 1` across all 5 tasks.
2. Add-only tests pass, confirming that deleting or modifying anchors is rejected.

## Gotchas
- Anchor names must strictly match those listed in `evolution/constitution/anchors.yaml` (resource caps are defined in `evolution/constitution/caps.yaml`).
- Tasks must return `{ pass: boolean, score?: number, detail?: string, failure_class?: string }`.
