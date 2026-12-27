# Feature: Autonomous Watcher Daemon

Tails the append-only ledger incrementally out-of-band without cron, filters for trigger checkpoints, enforces anti-storm min-gap limits, and triggers self-evolution cycles.

## Sub-features
- **Incremental tailing**: Reads only newly appended bytes, safely buffering partial lines, and tracks offset in `watch-state.json`.
- **Pidfile mutual exclusion**: Uses `watch.lock` and `cycle.lock` with dead PID steal detection.
- **Trigger checkpoint filtering**: Triggers evolution cycles exclusively on `"idle"`, `"turns"`, or `"fallback"` checkpoint families.
- **Anti-storm throttle**: Enforces cooldown (`DEFAULT_MIN_GAP_MINUTES = 10`, overridable via `--min-gap <minutes>`) between consecutive cycle runs.

## How to Get to It
Invoked as a background daemon or executed in single-shot mode via `--if-due`.

## Driving It

### Preconditions
Node.js 22+ installed.

### Verification Command
```bash
node evolution/builder/watch.ts --if-due --dry-run --min-gap 15
node --test evolution/builder/test/watch.test.ts
```

### Expected Result
1. `--if-due` runs cleanly, checking offset and lock state without hanging.
2. 7 watcher unit tests pass, verifying PID stealing, partial-line buffering, and trigger filters.

## Gotchas
- The watcher handles SIGINT/SIGTERM by releasing its lock. If killed via SIGKILL, subsequent runs will steal the dead lock automatically after verifying PID non-existence.
