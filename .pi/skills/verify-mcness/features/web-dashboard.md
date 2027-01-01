# Live Web Dashboard

`evolution/engine/dashboard.ts` serves a read-only local dashboard at `http://127.0.0.1:3110` (loopback only).

- Shows daemon heartbeat/ticks, pending/decided approvals, and recent signals.
- Approve/reject buttons write control spool requests; the dashboard never opens SQLite as a writer.
- HTML escapes all dynamic values.

## Verification

```bash
node evolution/engine/cli.ts dashboard --port 3119 >"$TMP/dashboard.log" 2>&1 &
curl -s http://127.0.0.1:3119/ | grep -q "mcness engine"
curl -s http://127.0.0.1:3119/api/state | grep -q '"counts"'
node --test evolution/engine/test/dashboard.test.ts
```
