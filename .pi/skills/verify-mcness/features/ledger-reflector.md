# Feature: Out-of-Band Session Reflector & Ledger

Scans Pi session transcripts under `~/.pi/agent/sessions/` (or `MCNESS_SESSIONS_DIR`) and, when running with default paths, pi-swarm-suite worker sessions under `<cwd>/.pi/swarm/teams/**/sessions/**` outside the active session, extracts friction signals, and appends them to the append-only ledger. The ledger defaults to `~/.mcness/signals.jsonl`; set `MCNESS_LEDGER_PATH` to override the path, or `MCNESS_LOCAL_LEDGER=1` to use `<root>/evolution/ledger/signals.jsonl`. No in-session extension or symlink is installed.

## Sub-features
- **Transcript parser (`reflect-core.ts`)**: Parses Pi JSONL session headers (including `cwd`), message turns, tool calls, and `toolResult` entries; extracts `tool_error` (any tool error), `failed_check` (failure text on `bash`/`edit` results, capability denials, superficial verification challenges), `rework` (second identical tool call), implicit corrections, and explicit corrections (`CORRECTION_RE`).
- **Swarm context propagation (`core.ts`, `reflect.ts`)**: `readSwarmContext()` reads pi-swarm-suite env (`PI_SWARM_MATE`, `PI_SWARM_TEAM_DIR`, `PI_SWARM_TASK_ID`); `inferSwarmContextFromSession()` derives `{agent, team, taskId, worktree}` from team session paths and session-header `cwd`; reflected signals carry `swarm` metadata.
- **Byte-safe incremental cursor (`reflect.ts`)**: Buffers partial trailing lines and persists `{offset, lastTurnId, toolsAvailable, sessionId, reworkSeen, pendingTurns, lastActivityTs, lastAssistantText, toolNames, sessionCwd, swarm}` to `~/.mcness/reflect-state.json` by default (or `dirname(ledgerPath)/reflect-state.json`; override with `MCNESS_REFLECT_STATE_PATH`; `MCNESS_LOCAL_LEDGER=1` uses `<root>/evolution/builder/reflect-state.json`) for idempotent rescans.
- **Pure ledger contract (`evolution/ledger/core.ts`)**: Signal types, `DEFAULTS`, regexes, `hashSignature`, `classifyToolEnd`, `ReworkTracker`, `makeEntry`, `validateEntry`, swarm context helpers, and legacy `checkpoint` acceptance.
- **Append-only writer**: `appendSignalsToLedger` creates the ledger parent and appends JSONL synchronously; ledger write errors throw, while reflector state-save errors are swallowed.

## How to Get to It
Automatic via the durable engine reflect task or manual one-shot:

```bash
node evolution/builder/reflect.ts
```

Output: `[mcness-reflect] Completed: scanned <n> session files, emitted <m> signals to ledger.`

## Driving It

### Preconditions
Node.js 22+ installed. Either Pi session transcripts exist or a fixture directory is supplied via `MCNESS_SESSIONS_DIR`.

### Verification Command
```bash
node --test evolution/ledger/test/core.test.ts evolution/builder/test/reflect.test.ts
# isolated live CLI drive (no repo state mutation)
REPO="$(pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/sessions"
printf '%s\n' '{"type":"session","id":"s-live","timestamp":"2026-12-29T10:00:00.000Z"}' '{"type":"message","id":"m1","timestamp":"2026-12-29T10:00:01.000Z","message":{"role":"assistant","content":[{"type":"text","text":"saya tidak memiliki akses terminal"}]}}' > "$TMP/sessions/a.jsonl"
(cd "$TMP" && MCNESS_SESSIONS_DIR="$TMP/sessions" MCNESS_LEDGER_PATH="$TMP/signals.jsonl" node "$REPO/evolution/builder/reflect.ts")
(cd "$TMP" && MCNESS_SESSIONS_DIR="$TMP/sessions" MCNESS_LEDGER_PATH="$TMP/signals.jsonl" node "$REPO/evolution/builder/reflect.ts")
grep -c 'capability_denial' "$TMP/signals.jsonl"
test "$(wc -l < "$TMP/signals.jsonl")" -eq 1
```

### Expected Result
1. 19 tests pass (10 ledger core + 9 reflector): schema validation, classifier heuristics, rework dedup, transcript parsing, capability-denial and correction detection, byte-safe/incremental idempotence, rework state persistence, pending-turn accounting/reset, pi-swarm env + worker-session swarm context ingestion.
2. Re-scanning the same transcript with the persisted cursor emits zero duplicate signals.

## Gotchas
- Transcript files are append-only; lines without a trailing newline are buffered and parsed only after completion.
- `checkpoint` remains a valid legacy ledger type for schema/holdout compatibility, but the reflector no longer emits checkpoint entries.
- Swarm worker transcripts live under `<root>/.pi/swarm/teams/<team>/sessions/<taskId>/`; the reflector infers `swarm` metadata from that path and the session-header `cwd` (`.pi/swarm/worktrees/<mate>`).
