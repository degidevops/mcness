# Feature: In-Band Signal Recorder & Ledger

Records user corrections, tool errors, failed checks, rework, and episode checkpoints without altering agent behavior (zero-behavior change).

## Sub-features
- **Zero-behavior guarantee**: All extension event handlers return `undefined`, acting strictly as notification observers.
- **Error classification**: Heuristically classifies output into `tool_error`, `failed_check`, or `rework`.
- **Append-only ledger**: Records immutable JSON lines into `~/.mcness/signals.jsonl` by default (or `<root>/evolution/ledger/signals.jsonl` when `MCNESS_LOCAL_LEDGER=1`, or path specified by `MCNESS_LEDGER_PATH`).
- **Swarm telemetry**: Ingests agent context (`PI_SWARM_AGENT`, `PI_SWARM_TEAM`, `PI_SWARM_TASK_ID`, `PI_SWARM_WORKTREE`) into an optional `swarm` entry field.
- **Dynamic root resolution & safe watcher spawn**: Discovers `evolution/builder/watch.ts` via directory tree traversal (`resolveMcnessRoot`) with fallback to `~/project/dstack/apps/mcness`, and attaches an error listener on child spawn to protect the host process from `ENOENT` crashes.

## How to Get to It
Active automatically whenever `pi` runs with `.pi/extensions/signal-recorder/` loaded, or driven via unit tests and test suites.

## Driving It

### Preconditions
Node.js 22+ installed.

### Verification Command
```bash
node --test .pi/extensions/signal-recorder/test/recorder.test.ts
```

### Expected Result
12 unit tests pass, confirming `validateEntry` (including swarm payload), regex classifiers, zero-behavior return values, and debounce windowing.

## Gotchas
- Ledger file must never be edited or truncated manually; it is strictly append-only.
- In tests, ensure `MCNESS_LOCAL_LEDGER=1` or temporary directory chdir is used to prevent polluting production ledger.
