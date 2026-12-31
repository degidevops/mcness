# Operator CLI

`evolution/engine/cli.ts` (also the `mcness` bin) is the single operator interface.

```bash
node evolution/engine/cli.ts doctor
node evolution/engine/cli.ts start            # daemon + dashboard in background (safe dry-run default)
node evolution/engine/cli.ts status
node evolution/engine/cli.ts export           # read-only JSON state
node evolution/engine/cli.ts approvals        # read-only pending rows
node evolution/engine/cli.ts approve <id>
node evolution/engine/cli.ts reject <id>
node evolution/engine/cli.ts dashboard --port 3110
node evolution/engine/cli.ts stop
node evolution/engine/cli.ts daemon --once
```

- SQLite is opened read-only by `status`, `export`, `approvals`, and the dashboard.
- `approve`, `reject`, and `stop` write atomic control spool requests; the daemon consumes them.
- Runtime PID/log files live in `.mcness-run/` (gitignored).

## Verification

```bash
node --test evolution/engine/test/cli.test.ts evolution/engine/test/envelope.test.ts
```
