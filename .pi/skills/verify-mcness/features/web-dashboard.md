# Feature: Live Web Dashboard

Provides a zero-dependency local HTTP web dashboard at `http://127.0.0.1:3110` displaying live statechart status, problem backlog clusters, applied patches, caps, and watcher logs.

## Sub-features
- **Zero-dependency server**: Built with standard Node.js `node:http`, needing no npm packages; port configurable via `MCNESS_PORT` (default 3110).
- **Auto-refresh UI**: Zero-dependency HTML with inline JavaScript refreshing the page every 5 seconds via `setInterval(() => location.reload(), 5000)`.
- **Statechart & Backlog visualization**: Renders current macro/micro state, candidate ID, clustered error signatures, applied patches, and constitutional caps.
- **JSON API**: Read-only JSON endpoint at `/api/data`.

## How to Get to It
Launch `node evolution/builder/dashboard.ts` and query port 3110.

## Driving It

### Preconditions
Port 3110 available.

### Verification Command
```bash
node --test evolution/builder/test/dashboard.test.ts
# live HTTP check
TMP="$(mktemp -d)"
trap 'kill "$PID" 2>/dev/null || true; rm -rf "$TMP"' EXIT
HOME="$TMP" MCNESS_PORT=3119 node evolution/builder/dashboard.ts >"$TMP/dashboard.log" 2>&1 &
PID=$!
for i in $(seq 1 50); do curl -fsS http://127.0.0.1:3119/api/data -o "$TMP/api.json" && break; sleep 0.1; done
curl -fsS http://127.0.0.1:3119/ | grep -q "Live Statechart Lifecycle"
node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!d.status||!Array.isArray(d.backlog)||!d.completed||!d.caps)process.exit(1)' "$TMP/api.json"
```

### Expected Result
1. Dashboard unit tests pass, verifying data collection and HTML generation containing `mcness Self-Evolution Dashboard`, `Antrean Masalah (Backlog)`, and `Perbaikan Selesai`.
2. Live HTTP check returns `200` with `Live Statechart Lifecycle` and valid JSON keys (`status`, `backlog`, `completed`, `caps`).

## Gotchas
- The dashboard is read-only and will never mutate system state or apply patches directly from HTTP requests.
- The unit test does not assert `Live Statechart Lifecycle`; verify that string through the live HTTP check.
