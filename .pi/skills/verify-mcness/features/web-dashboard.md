# Feature: Live Web Dashboard

Provides a zero-dependency local HTTP web dashboard at `http://127.0.0.1:3110` displaying live statechart status, problem backlog clusters, applied patches, caps, and watcher logs.

## Sub-features
- **Zero-dependency server**: Built with standard Node.js `node:http`, needing no npm packages; port configurable via `MCNESS_PORT` (default 3110).
- **Auto-refresh UI**: Pure CSS/HTML UI refreshing every 5 seconds.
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
```

### Expected Result
Dashboard unit tests pass, verifying data collection and HTML generation containing `Live Statechart Lifecycle` and `Antrean Masalah`.

## Gotchas
- The dashboard is read-only and will never mutate system state or apply patches directly from HTTP requests.
