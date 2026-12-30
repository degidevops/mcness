# Feature: Cross-Platform Runner CLI

Zero-dependency Node command center (`scripts/mcness.mjs`) for running and supervising mcness on Linux, macOS, Termux, and Windows without shell-specific tooling.

## Sub-features
- **Unified commands**: `doctor`, `test`, `prove`, `bench`, `reflect`, `cycle`, foreground `watch`/`dashboard`, and background `start`/`stop`/`restart`/`status`/`logs` for `watcher`, `dashboard`, or `all`.
- **Safe watcher default**: Background watcher runs with `--dry-run` unless `--apply` is passed explicitly; `--dry-run` and `--apply` are mutually exclusive.
- **Process supervision**: Detached child process with PID metadata in `.mcness-run/<service>.pid` and captured logs in `.mcness-run/logs/`; starts verify lock/HTTP readiness, stops send SIGTERM then SIGKILL, and clean up locks and PID files.
- **Cross-platform paths**: Resolves repo root from the script location, overridable with `MCNESS_ROOT`; dashboard port overridable with `--port` or `MCNESS_PORT`.
- **Logs & status**: `status` reports running/stopped with source PID/mode/URL and exits non-zero if any requested service is stopped; `logs` tails runner logs (with fallback to `evolution/reports/watcher.log`) and supports `--follow`.

## How to Get to It
Run from the repository root: `node scripts/mcness.mjs <command>`.

## Driving It

### Preconditions
Node.js 22+ installed.

### Verification Command
```bash
node scripts/mcness.mjs help
node scripts/mcness.mjs doctor
node --test evolution/builder/test/runner.test.ts
```

### Expected Result
1. `help` prints documented commands/flags; `doctor` ends with `[doctor] mcness environment is 100% HEALTHY and SAFE.`
2. 4 runner tests pass: argument parsing/validation, background watcher start/status/logs/stop with lock cleanup, `--apply` mode switch, and `start all` dashboard HTTP readiness + stop all.

## Gotchas
- Runtime files live under `.mcness-run/` (gitignored) inside `MCNESS_ROOT` or the repo root; stale PID files are cleaned automatically when the process is no longer alive.
- Dashboard HTTP readiness polling requires network loopback access to `127.0.0.1:<port>`; if another process owns the port, start fails before reporting ready.
- `--if-due` and `--follow` are constrained: `--if-due` is foreground `watch` only, and `--follow` requires a single target (`watcher` or `dashboard`).
