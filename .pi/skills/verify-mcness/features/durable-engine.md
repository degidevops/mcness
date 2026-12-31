# Durable Engine Tasks

The engine (`evolution/engine/`) uses `@earendil-works/pi-durable` with SQLite as the sole writer. No lock files or JSON runtime state exist.

## Task graph

- **Service ingest** (`tasks/service-ingest.ts`): reads `~/.mcness/signals.jsonl` with a byte-offset cursor in SQLite and dedups by signal hash.
- **Service control** (`tasks/service-control.ts`): drains the atomic control spool (`~/.mcness/control/*.json`) for `approve`, `reject`, and `stop`.
- **Trigger** (`tasks/trigger.ts`): polls every minute, runs reflect → cluster → cycle when due. Trigger evaluation (`trigger-eval.ts`) uses idle 15m, turns 20, fallback 6h, backlog, and anti-storm `min_gap_minutes` from `caps.yaml`.
- **Reflect** (`tasks/reflect.ts`): scans Pi sessions and swarm worker sessions, appends signals, persists cursors and pending turns in SQLite.
- **Cluster** (`tasks/cluster.ts`): clusters ledger signals and persists snapshot/attempts.
- **Cycle** (`tasks/cycle.ts`): resumable chain `propose → admit → bench → gate → apply → publish → deploy → prune`.

## Verification

```bash
MCNESS_HOME="$TMP" MCNESS_DB_PATH="$TMP/engine.sqlite" MCNESS_LEDGER_PATH="$TMP/signals.jsonl" MCNESS_CONTROL_DIR="$TMP/control" node evolution/engine/cli.ts daemon --once
test -f "$TMP/engine.sqlite"
node --test evolution/engine/test/tasks.test.ts evolution/engine/test/trigger-eval.test.ts evolution/engine/test/ingest.test.ts
```

A crash-resume test covers the publish window; restart resumes the committed phase without opening a second PR.
