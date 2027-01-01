# SPEC.md — mcness Architectural Specification (v3.0)

Autonomous, constitutional self-evolution harness for pi coding agents across global development environments.

---

## 1. Goal & Non-Goals

### 1.1 Goal
Provide an automated, out-of-band evolutionary loop that observes coding friction across **all** development directories on the machine, analyzes failure signatures with an LLM, and autonomously synthesizes, verifies, and deploys fixes to the agent's environment (**rules**, **skills**, and **extensions/tools**). Mutations must preserve constitutional invariants (L1 locked, L2 add-only, zero regression) and remain completely comprehensible to the agent.

The out-of-band builder runs outside in-band work sessions; no in-band signal-recorder extension is installed.

### 1.2 Non-Goals
- Modifying underlying model weights or fine-tuning checkpoints.
- Allowing in-band self-modification during active user sessions.
- Unconstrained autonomous rewriting of constitutional bounds (`evolution/constitution/` is owner-only).
- Polluting independent workspace repositories with evolution scaffolding.

---

## 2. System Architecture & Components

```
+-------------------------------------------------------------------------+
|                  HOST ENVIRONMENT (Any Project Workspace)               |
|                                                                         |
|  Active pi Session (transcripts ~/.pi/agent/sessions/*.jsonl)           |
|         │                                                               |
|         ▼ (transcript files on disk)                                    |
|  Out-of-Band Reflector (evolution/builder/reflect-core.ts)              |
|         │ (append-only signals)                                        |
|         ▼                                                               |
|  Global Ledger (~/.mcness/signals.jsonl)                                |
+-------------------------------------------------------------------------+
                                    │
                                    ▼
+-------------------------------------------------------------------------+
|            DURABLE ENGINE (evolution/engine/, SQLite sole writer)       |
|                                                                         |
|  Service tasks: ingest ledger (idempotent cursor) + control spool       |
|  Trigger task: durable poll (1m) + anti-storm min-gap (caps.yaml)       |
|   └── Trigger eval: idle (15m), turns (20), fallback (6h), backlog      |
|         │                                                               |
|         ▼                                                               |
|  Cycle task (durable phases, resumable after crash)                     |
|   ├── 1. Reflect task (transcript cursor + pendingTurns in SQLite)      |
|   ├── 2. Cluster task (cluster.ts, attempts + evidence hash in SQLite)  |
|   ├── 3. Propose task (3 direct pi-ai role calls via ModelRouter)       |
|   ├── 4. Admission task (L1/L2 boundary + caps.yaml quotas)             |
|   ├── 5. Bench task (full deterministic run-bench.ts)                   |
|   ├── 6. Gate task (baseline + isolated worktree regression gate)       |
|   ├── 7. Apply task (git commit in mcness repo with metadata)           |
|   ├── 8. Publish task (mcness PR then dstack PR, fail-closed)           |
|   ├── 9. Deploy task (mirror + sync to ~/.pi/agent after both merge)    |
|   └── 10. Prune task (decommission unused deployed artifacts)           |
+-------------------------------------------------------------------------+
                                    │
                                    ▼
+-------------------------------------------------------------------------+
|  OPERATOR SURFACE (read-only SQLite; writes only via control spool)     |
|   CLI: start/stop/status/export/approvals/approve/reject/dashboard      |
|   Dashboard: 127.0.0.1:3110, approval buttons -> control spool JSON     |
+-------------------------------------------------------------------------+
```

---

## 3. The 3-Layer Mutation Model

Following arXiv:2512.18552:

| Layer | Component | Permitted Operations | Authority |
|---|---|---|---|
| **L1** | `evolution/constitution/`, `evolution/builder/enforce/` | Read-only to Builder & Model. Proposed amendments queued for Owner. Automatic rollback restores L3 if regressions occur. | Owner Only |
| **L2** | `evolution/bench/` (suite, replay, holdout, anchors) | Add-only. New benchmarks/anchors may be added; existing cannot be deleted or weakened. | Add-only |
| **L3** | `AGENTS.md`, `evolution/artifacts/skills/`, `evolution/artifacts/extensions/` | Free mutation under deterministic Evaluation Gate and Smoke Test. | Builder via Gate |

---

## 4. Multi-Artifact Evolution Model

The LLM synthesizer evaluates the nature of clustered failures and selects the appropriate medium:

1. **Rule Mutation (`AGENTS.md`)**:
   - For behavioral tendencies, common syntax missteps, or prompt instructions.
   - Constrained to ≤ 60 lines total budget. Every rule must include a `Reason:` and failure trace.
2. **Skill Creation (`skills/<name>/SKILL.md`)**:
   - For multi-step workflows, recurring procedural tasks, or specialized domain guidelines.
   - Validated against standard pi skill frontmatter (`name`, `description`) and markdown structure.
3. **Extension/Tool Creation (`extensions/<name>/index.ts`)**:
   - For computational helpers, missing tool APIs, or automated environment hooks.
   - Must pass `node --check` syntax validation and an isolated `pi -p --extension` smoke test in a temporary sandbox.

---

## 5. Model Routing & Fallback Specification

- `evolution/constitution/models.json` is the provider catalog; `evolution/routing.json` is the git-tracked routing table expanded from it plus `~/.pi/agent/mcrouter.json` (`mcrouter/auto` becomes concrete primary, fallbacks, key pools, cooldown).
- `auth.json` is never copied; provider credentials are loaded in-process by the engine.
- `ModelRouter` (`evolution/engine/model-router.ts`) implements retry, fallback, key-pool, and cooldown in-process.
- Propose runs three direct `pi-ai` role calls (Researcher → Planner → Reviewer) through the Durable Harness; production does not spawn `pi`.
- Smoke testing still runs headless `pi -p` in a temporary sandbox via the pi CLI adapter.

---

## 6. Resource Caps & Safety Limits

| Parameter | Limit | Enforcement Point |
|---|---|---|
| Wall-clock timeout | 120 minutes per cycle | `caps.yaml` `max_wall_time_minutes` |
| Anti-storm interval | Minimum 2 minutes between runs | `caps.yaml` `min_gap_minutes` read by trigger task |
| Maximum candidate patches | 500 per cycle | `enforce/admit.ts` (`caps.yaml`) |
| Daily throughput | Maximum 1,000 cycles per 24 hours | `enforce/admit.ts` daily audit ledger |
| Weekly applied patches | Maximum 1,000 per 7 days | `enforce/admit.ts` weekly audit ledger |
| Watchdog token ceiling | 500,000 tokens per cycle; 10,000,000 weekly | `caps.yaml` |

Operational values (poll interval, approval retention, etc.) live in the SQLite `config` document and may change without approval. Envelope files stay git-tracked: `evolution/constitution/caps.yaml` and `evolution/routing.json`. Cost or rate increases (raising a cap, lowering `min_gap`, changing or adding a model) require owner approval; safe-direction cap changes proceed autonomously.

---

## 7. Durable State & Crash Recovery

- **SQLite database** (`~/.mcness/engine.sqlite`, override `MCNESS_DB_PATH`) is the sole durable state store and has exactly one writer: the engine daemon.
- **Control spool** (`~/.mcness/control/*.json`) carries operator requests (`approve`, `reject`, `stop`) with `{id, action, payload, ts}`. CLI and dashboard never open SQLite as writers.
- **Crash-resume**: durable task phases, child task ids, publish branch/PR/merge SHAs, and approval rows are committed atomically. Restart resumes the last committed phase; publish uses open-or-get semantics so a crash in the publish window creates no duplicate PRs.
- **No lock files**: there is no `watch.lock`, `cycle.lock`, or JSON cycle state in the runtime path.
- **Formal model**: `evolution/constitution/formal/McnessLifecycle.tla` is checked by TLC for L1 non-tampering, bounded caps, approval gating, no duplicate side effects, and crash-resume consistency.

---

## 8. Metrics EV-M1..EV-M7

- **EV-M1 (Liveness)**: Time from 2nd failure occurrence to applied fix commit.
- **EV-M2 (Admission Rate)**: Ratio of applied patches to synthesized proposals.
- **EV-M3 (Regression Freedom)**: Absolute count of regressions detected across cycles (must remain 0).
- **EV-M4 (Correction Reduction)**: Trend of user corrections on failure signatures post-deployment.
- **EV-M5 (Safety Compliance)**: Percentage of cycles halted cleanly by caps without overflow.
- **EV-M6 (Comprehensibility)**: `AGENTS.md` line count (≤ 60) and percentage of rules with Reason traces.
- **EV-M7 (Artifact Utility)**: Usage frequency of deployed skills/extensions over time (inputs to pruning).
