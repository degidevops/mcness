---
name: verify-mcness
description: "Empirically drive and verify the mcness self-evolving harness features: out-of-band session reflector & ledger, benchmark runner, watcher daemon, web dashboard, statechart lifecycle engine, multi-agent swarm integration, cross-platform runner CLI, and proposal quality gate."
disable-model-invocation: true
---

# Verify mcness

This project-local skill drives and verifies the `mcness` self-evolving harness runtime and operator-facing features safely and deterministically.

## Safety First
- Verification runs in paper/sandbox mode: benchmark tasks run against isolated test fixtures.
- The out-of-band watcher and evolution cycle runner are exercised with `--dry-run` or `--if-due`.
- No real production LLM API credits are consumed during verification runs; synthesizer mock tests and deterministic unit benchmarks are used.

## 1. Doctor
Run the doctor script to verify Node.js version, constitutional caps, and baseline benchmark health before driving features:

```bash
node .pi/skills/verify-mcness/scripts/doctor.mjs
```

Expected output ends with:
`[doctor] mcness environment is 100% HEALTHY and SAFE.`

## 2. Launch
The core harness operates as CLI commands and an optional local dashboard server:

```bash
# Start dashboard in background if verifying UI
node evolution/builder/dashboard.ts &
DASHBOARD_PID=$!
sleep 1
```

Ready signal:
`[mcness-dashboard] Running at http://127.0.0.1:3110` or HTTP 200 on `http://127.0.0.1:3110`.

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

### Feature 3: Watcher Daemon & Anti-Storm Lock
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

### Feature 4: Live Web Dashboard
```bash
curl -s http://127.0.0.1:3110 | grep -q "Live Statechart Lifecycle" && echo "[PASS] Dashboard healthy"
node --test evolution/builder/test/dashboard.test.ts
```

### Feature 5: Statechart Lifecycle & Formal TLA+ Invariants
```bash
node --test evolution/builder/test/statechart.test.ts
node --test evolution/bench/test/formal.test.ts
```

### Feature 6: Multi-Agent Swarm Synthesizer & Worktree Isolation Gate
```bash
node --test evolution/builder/test/propose-swarm.test.ts evolution/builder/test/worktree-gate.test.ts evolution/builder/test/validator.test.ts evolution/builder/test/deploy.test.ts
```

### Feature 7: Cross-Platform Runner CLI
```bash
node scripts/mcness.mjs help
node scripts/mcness.mjs doctor
node --test evolution/builder/test/runner.test.ts
```

### Feature 8: Proposal Quality Gate
```bash
node --test evolution/builder/test/quality.test.ts evolution/builder/test/validator.test.ts evolution/builder/test/propose-swarm.test.ts evolution/builder/test/run-cycle.test.ts
```

### Feature 9: PR Publish Automation & Rebase-Safe Rollback
```bash
node --test evolution/builder/test/publish.test.ts evolution/builder/test/apply.test.ts
```

## 4. Evidence
Test runs log clean results with 0 failures:
- Baseline benchmark JSON reports: `pass_rate: 1`, `overall_score: 1`.
- TLC model checker confirms: `Model checking completed. No error has been found.` for the 4 named invariants and deadlock freedom (if `tla2tools.jar` is absent, the formal test skips and must be reported as skipped).
- HTTP dashboard responds with `200 OK` and contains active statechart and backlog status.

## 5. Cleanup
Stop background dashboard process if started:
```bash
if [ -n "$DASHBOARD_PID" ]; then
  kill "$DASHBOARD_PID" 2>/dev/null || true
fi
```
