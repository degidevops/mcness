---
name: verify-mcness
description: "Empirically drive and verify the mcness durable self-evolving harness: out-of-band reflector & ledger, benchmark runner, durable SQLite engine tasks, read-only dashboard, TLA+ lifecycle model, swarm integration, envelope approvals, and PR publish chain."
disable-model-invocation: true
---

# Verify mcness

This project-local skill drives and verifies the `mcness` durable self-evolving harness runtime and operator-facing features safely and deterministically.

## Safety First
- Verification runs in sandbox/temp directories; benchmark tasks run against isolated fixtures.
- No real production LLM API credits are consumed during verification; model calls are mocked in tests.
- The durable engine daemon is exercised with `daemon --once` in a temp `MCNESS_HOME`; live production publish remains owner-triggered.

## 1. Doctor
Run the doctor script to verify Node.js version, constitutional caps, and baseline benchmark health:

```bash
node .pi/skills/verify-mcness/scripts/doctor.mjs
```

Expected output ends with:
`[doctor] mcness environment is 100% HEALTHY and SAFE.`

## 2. Launch
The engine runs as a durable SQLite daemon with an operator CLI and read-only dashboard:

```bash
node evolution/engine/cli.ts doctor
node evolution/engine/cli.ts daemon --once   # one-shot isolated tick
node evolution/engine/cli.ts dashboard --port 3110 &
DASHBOARD_PID=$!
sleep 1
```

Ready signal: HTTP 200 on `http://127.0.0.1:3110/` with `mcness engine` and `/api/state` returning JSON.

## 3. Drive

### Feature 1: Out-of-Band Session Reflector & Ledger
```bash
node --test evolution/ledger/test/core.test.ts evolution/builder/test/reflect.test.ts
```

### Feature 2: Benchmark Runner & L2 Add-Only Gate
```bash
node evolution/builder/run-bench.ts
node --test evolution/bench/test/add-only.test.ts
```

### Feature 3: Durable Engine Tasks & Trigger
```bash
set -e
REPO="$(pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
MCNESS_HOME="$TMP" MCNESS_DB_PATH="$TMP/engine.sqlite" MCNESS_LEDGER_PATH="$TMP/signals.jsonl" MCNESS_CONTROL_DIR="$TMP/control" node "$REPO/evolution/engine/cli.ts" daemon --once
test -f "$TMP/engine.sqlite"
test ! -e "$TMP/watch.lock" && test ! -e "$TMP/cycle.lock"
node --test evolution/engine/test/tasks.test.ts evolution/engine/test/trigger-eval.test.ts evolution/engine/test/ingest.test.ts
```

### Feature 4: Live Read-Only Dashboard
```bash
curl -s http://127.0.0.1:3110 | grep -q "mcness engine" && echo "[PASS] Dashboard healthy"
curl -s http://127.0.0.1:3110/api/state | grep -q '"counts"' && echo "[PASS] State API healthy"
node --test evolution/engine/test/dashboard.test.ts
```

### Feature 5: Formal TLA+ Durable Lifecycle
```bash
node --test evolution/bench/test/formal.test.ts
```

### Feature 6: Multi-Agent Swarm Integration & Worktree Isolation
```bash
node --test evolution/builder/test/propose-swarm.test.ts evolution/builder/test/worktree-gate.test.ts evolution/builder/test/validator.test.ts evolution/builder/test/deploy.test.ts
```

### Feature 7: Proposal Quality Gate & Durable Cycle
```bash
node --test evolution/builder/test/quality.test.ts evolution/engine/test/v35-tasks.test.ts evolution/engine/test/cycle.test.ts
```

### Feature 8: Envelope Approvals & Operator CLI
```bash
node --test evolution/engine/test/envelope.test.ts evolution/engine/test/cli.test.ts
```

### Feature 9: PR Publish Automation & Rebase-Safe Rollback
```bash
node --test evolution/builder/test/publish.test.ts evolution/builder/test/apply.test.ts evolution/engine/test/enforce.test.ts
```

## 4. Evidence
- Baseline benchmark JSON reports `pass_rate: 1`, `overall_score: 1`.
- TLC confirms `Model checking completed. No error has been found.` for 6 named invariants and deadlock freedom (if `tla2tools.jar` is absent, the formal test skips and must be reported as skipped).
- `daemon --once` creates `engine.sqlite` and exits 0 with no lock files.
- Dashboard responds 200 with approvals table and `/api/state` JSON.

## 5. Cleanup
Stop background dashboard process if started:
```bash
if [ -n "$DASHBOARD_PID" ]; then
  kill "$DASHBOARD_PID" 2>/dev/null || true
fi
```
