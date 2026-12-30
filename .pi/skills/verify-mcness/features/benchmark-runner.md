# Feature: Deterministic Benchmark Runner & Add-Only Evaluation

Evaluates system tasks across `suite/`, `replay/`, and `holdout/` directories, enforcing the constitutional invariant that benchmark tasks and anchors can never be removed or weakened.

## Sub-features
- **Multi-suite evaluation**: Collects and grades every `*.ts` in `evolution/bench/suite/`, plus `grade-replay.ts` and `grade-holdout.ts`.
- **L2 Add-Only Gate**: Runtime admission (`admit.ts`) rejects L1 writes and any non-create change under `evolution/bench/`; `add-only.test.ts` checks git diff deletions (`D` status) and mandatory anchor IDs in `anchors.yaml`.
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
2. Add-only tests pass, confirming no bench files are deleted and all mandatory anchor IDs are present in `evolution/constitution/anchors.yaml`.

## Gotchas
- Anchor names must strictly match those listed in `evolution/constitution/anchors.yaml` (resource caps are defined in `evolution/constitution/caps.yaml`).
- `add-only.test.ts` only flags deleted (`D`) paths from git diff; runtime admission rejects modified bench files too.
- Tasks must return `{ pass: boolean, score?: number, detail?: string, failure_class?: string }`.
