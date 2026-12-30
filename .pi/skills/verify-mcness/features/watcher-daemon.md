# Feature: Autonomous Watcher Daemon

Scans Pi session transcripts out-of-band via the reflector, evaluates pending-turn triggers, enforces anti-storm min-gap limits, and triggers self-evolution cycles.

## Sub-features
- **Transcript reflection & pending turns**: Calls `runReflection()` in-process from `evolution/builder/reflect.ts`, tracking byte-safe cursor offsets and `pendingTurns`/`lastActivityTs` in `~/.mcness/reflect-state.json` (or `dirname(ledgerPath)/reflect-state.json`; `MCNESS_REFLECT_STATE_PATH` overrides). Also watches and scans pi-swarm-suite worker sessions under `<root>/.pi/swarm/teams/`.
- **Pidfile mutual exclusion**: Uses `watch.lock` and `cycle.lock` with dead PID steal detection.
- **Trigger evaluation**: Fires when total pending assistant turns reach 20 (`turns`), a session with pending turns is idle for 15m (`idle`), the 6h fallback elapses since the last cycle with pending activity (`fallback`), or deferred backlog remains after min-gap (`backlog`).
- **Anti-storm throttle**: Enforces cooldown from `caps.yaml` `per_cycle.min_gap_minutes` (currently 2m; `--min-gap <minutes>` overrides; `watch-core.ts` fallback default is 10m) between consecutive cycle runs; `resetPendingTurns()` clears accumulated counters after each cycle.
- **Backlog resilience & live progress**: `run-cycle.ts` skips clusters with no concrete evidence tokens, backs off failed/rejected signatures (6h→24h, retried when evidence hash changes), prioritizes grounded clusters, runs async synthesis with per-cluster timeout + `AbortSignal`, emits heartbeat/live log lines through `onLog`, and reports `skipped_count`/`deferred_count` separately.

## How to Get to It
Invoked as a background daemon or executed in single-shot mode via `--if-due`.

## Driving It

### Preconditions
Node.js 22+ installed.

### Verification Command
```bash
set -e
REPO="$(pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/evolution/builder" "$TMP/sessions"
(cd "$TMP" && MCNESS_HOME="$TMP" MCNESS_LEDGER_PATH="$TMP/signals.jsonl" MCNESS_SESSIONS_DIR="$TMP/sessions" node "$REPO/evolution/builder/watch.ts" --if-due --dry-run --min-gap 15)
test ! -e "$TMP/evolution/builder/watch.lock"
node --test evolution/builder/test/watch.test.ts
```

### Expected Result
1. `--if-due` runs cleanly, scans the isolated sessions directory, releases `watch.lock`, and exits 0 without triggering a cycle.
2. 11 watcher unit tests pass, verifying trigger evaluation (idle/turns/fallback/min-gap/backlog), compact reason summaries, PID stealing, lock release, CLI caps-derived min-gap, and CLI single-shot behavior. Backlog retry/prioritization, timeout/abort, and live heartbeat logs are verified in `evolution/builder/test/run-cycle.test.ts`.

## Gotchas
- The watcher handles SIGINT/SIGTERM by releasing its lock. If killed via SIGKILL, subsequent runs will steal the dead lock automatically after verifying PID non-existence.
- `watch.ts` resolves lock/state/log paths (`watch.lock`, `cycle.lock`, `watch-state.json`, `watcher.log`) from `process.cwd()`, while `reflect.ts` persists its cursor in `~/.mcness/reflect-state.json` by default (or `dirname(MCNESS_LEDGER_PATH)/reflect-state.json`). Run watcher verification from an isolated temp cwd with `MCNESS_HOME`/`MCNESS_LEDGER_PATH` set inside the temp dir; `MCNESS_SESSIONS_DIR` alone can read/write real home state.
- Backoff state lives in `evolution/reports/cluster-attempts.json` (gitignored runtime state); clearing it forces immediate retry of rejected clusters.
