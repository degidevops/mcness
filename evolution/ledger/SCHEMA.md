# Signal Ledger Schema (EV-1)

**File:** `~/.mcness/signals.jsonl` (or `MCNESS_LEDGER_PATH`; set `MCNESS_LOCAL_LEDGER=1` for `evolution/ledger/signals.jsonl`) — append-only, one JSON object per line, never rewritten.
**Written by:** `evolution/builder/reflect.ts` via pure schema/classifier in `evolution/ledger/core.ts` (out-of-band, append-only).
**Read by:** out-of-band builder (EV-3) and benchmark/replay tooling (EV-2).

## Fields

| Field | Type | Required | Meaning |
|---|---|---|---|
| `ts` | string (ISO 8601 UTC) | yes | when the event was observed |
| `type` | `"tool_error" \| "user_correction" \| "gate_violation" \| "failed_check" \| "rework" \| "checkpoint"` | yes | failure class or checkpoint trigger |
| `session_id` | string | yes | pi session id from transcript header (`id`) or filename fallback |
| `entry_ref` | string \| null | yes | tool call id, message id, or null if unavailable |
| `task_ref` | string \| null | yes | task-contract id when one exists (Fase 2 integration); null in EV-1 |
| `signature` | string | yes | stable hash identifying the failure pattern (dedup key for candidates) |
| `detail` | object | yes | type-specific payload (see below) |
| `swarm` | object | no | optional multi-agent swarm metadata `{agent?, team?, taskId?, worktree?}` |

## `detail` payloads

- **tool_error** — `{toolName, errorPreview}` where `errorPreview` is the first 200 chars of the error text.
- **failed_check** — `{toolName, match}` or reflection form `{family:"reflection", anomaly, summary, evidence, sampleText?}` — heuristic: bash/edit result text matching test-failure patterns (see `evolution/ledger/core.ts` `FAILED_CHECK_RE`), or transcript reflection detecting capability denial / superficial verification. Conservative by design; false negatives preferred over noise.
- **user_correction** — `{preview}` or reflection form `{family:"reflection", anomaly:"implicit_correction"|"explicit_correction", summary, evidence, userCorrection?, priorAssistantContext?}` — user message matching correction patterns (`CORRECTION_RE`) or implicit correction heuristics in `reflect-core.ts`.
- **gate_violation** — `{source, reason}` — reserved for the Fase 2 enforcement gate and EV-3 admission control; the type exists from EV-1 so the ledger format is stable.
- **rework** — `{toolName, count}` — same tool+args signature observed a second time within the session (first repeat only; further repeats do not re-emit).
- **checkpoint** — `{family, reason}` — legacy entry retained for backward compatibility; the out-of-band reflector no longer emits checkpoint entries (watcher triggers come from reflected `pendingTurns`), but existing ledgers and validators still accept them.

## Signature computation

`signature = djb2hex(normalize(type + ":" + canonicalPayload))` — stable across runs for the same input pattern. Exact function: `hashSignature()` in `evolution/ledger/core.ts`.

## Invariants (validated by tests)

1. Append-only: the out-of-band reflector never rewrites, truncates, or deletes the file.
2. One entry per observed event of a class; repeated scans of the same transcript bytes are idempotent via byte-offset cursors.
3. The reflector runs entirely outside active sessions, so it never blocks, mutates, or delays tool calls or results; writes use wrapped synchronous `appendFileSync`.
4. Ledger writes or transcript read failures must degrade silently and never crash the watcher or active session.
