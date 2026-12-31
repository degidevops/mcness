# PROPOSAL-002: Durable Harness-Agnostic Self-Evolution Engine on pi-durable

- **Author**: mcness Core Team (grill session with Owner @degidevops)
- **Created**: 2026-12-30
- **Re-grilled**: 2026-12-31 — decisions locked against repo + pi-durable 1.12.0
- **Status**: Delivered — v3.0.0 durable engine cutover complete (V3-1…V3-8)
- **Target**: mcness v3.0.0
- **Supersedes**: parts of `PROPOSAL-001` and `ADR-001` (orchestration, reasoning runtime, state storage, caps governance)

---

## 1. Executive Summary

Replace the imperative mcness builder with a durable engine built on `@earendil-works/pi-durable@1.12.0`
and `@earendil-works/pi-ai@1.12.0`. Every phase of the evolution lifecycle becomes a Durable task with
checkpoints, mutable engine state moves into one SQLite Durable storage, and reasoning runs on a Durable
`Harness` backed directly by `pi-ai` instead of shelling out to headless `pi -p` (which remains only as
the artifact smoke test).

The engine keeps a harness-neutral adapter boundary (`ingress` / `egress`). The first and only adapter in
this scope is **pi CLI**. Pi Roam and other harnesses are deliberately deferred, but the boundary is shaped
so adding them does not require reworking the core.

The repo has no `package.json` today; this proposal introduces one with exact-pinned dependencies and
`node --test` scripts. The pre-v3 suite baseline was 101 passing tests; the delivered durable engine has 145 passing tests.

---

## 2. Motivation

Current mcness (`evolution/builder/`) has three structural weaknesses:

1. **Crash fragility** — the riskiest window (gate → apply → publish → deploy → prune) is protected only
   by `watch.lock` / `cycle.lock` files, a daemon loop, and a hand-rolled `cycle-state.json` snapshot with
   dead-PID reset. A process death mid-cycle leaves no resumable checkpoint and risks partial deployment.
2. **Tight coupling to the pi binary** — synthesis, swarm proposal, coherence, and smoke tests all execute
   `pi -p --model ...`. The engine cannot reason without a pi CLI install, and reimplements retries/timeouts
   that the Durable Harness already provides. The `mcrouter/auto` pointer also hides the real routing
   policy in `~/.pi/agent/mcrouter.json`.
3. **Harness-specific assumptions baked into the core** — transcript ingestion, artifact validation, and
   deployment targets assume pi CLI layouts (`~/.pi/agent/{sessions,skills,extensions}`), making any future
   harness support a rewrite rather than an adapter.

Testing this design early prevents a full migration later and establishes a substrate that can support
multi-harness evolution without touching the core pipeline again.

---

## 3. Scope

### In scope (wave 1)

- pi CLI as the only ingress/egress adapter.
- Full lifecycle migration to pi-durable tasks:
  trigger → reflect → cluster → propose → admit → gate → smoke → apply → publish (mcness PR) →
  publish (dstack PR) → deploy → prune.
- Engine-owned state in Durable SQLite storage; one writer daemon; `mcness` CLI plus local dashboard.
- Owner-gated envelope changes (caps + model routing) via CLI and dashboard approval actions.
- Parity with existing mcness behavior, proven by behavior tests, plus new crash-resume tests.
- Legacy pipeline, watcher loop, lock files, and `statechart.ts` deleted after parity is proven.
- `McnessLifecycle.tla` updated to the new lifecycle and TLC kept in the Definition of Done.

### Non-goals

- Pi Roam adapter (ingress and egress).
- Any harness other than pi CLI.
- Roam plugin / UI for control.
- Remote or authenticated dashboard; the dashboard binds `127.0.0.1` only.
- Multi-machine sync or central hub.

### Deferred deliberately

- Pi Roam adapter: mutation scope (user config + generated plugins, base Roam untouched), ingress via a
  thin bridge plugin writing a normalized spool consumed by the daemon.
- Other harnesses.
- Multi-machine ledger/proposal exchange.

---

## 4. Locked Decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | Goal is a harness-agnostic evolution engine; wave 1 implements pi CLI only behind a neutral adapter contract | Prove substrate on one harness before generalizing |
| D2 | Local-first per machine; one engine per machine; daemon is the sole SQLite writer; CLI and dashboard open SQLite read-only; operator commands write atomic request files to `~/.mcness/control/` spool | pi-durable has no cross-process locking; one writer plus read-only viewers is safe |
| D3 | Engine is a standalone daemon, not a Roam plugin | pi CLI evolution must not depend on Roam liveness |
| D4 | Entire lifecycle is Durable tasks; `watch.lock` / `cycle.lock` and ad-hoc watcher loop removed | Crash safety in the gate→apply→publish→deploy window is the main win |
| D5 | Reasoning layer is pi-durable Harness + pi-ai only; no `pi-coding-agent` dependency. Adapter builds providers from `~/.pi/agent/models.json` (`createProvider`) and credentials from `~/.pi/agent/auth.json` (file-backed `CredentialStore`); env vars fall back. Engine `ModelRouter` ports mcrouter policy (primary/fallbacks/timeout/retry/key-pool/cooldown). Headless `pi -p` only for artifact smoke tests | Removes engine dependency on pi binary while keeping artifact validation against real pi |
| D6 | Envelope = every field in `caps.yaml` + model routing (`primary`/`fallbacks`/`timeout_seconds` in `evolution/routing.json`). Cost/rate-increasing changes (raise cap, lower `min_gap`, change/add model) require an owner-approved signal; safe-direction changes (lower cap, raise `min_gap`) are autonomous. Operational values (trigger idle/turns/fallback, signal threshold, cluster backoff, retry, per-cluster timeout bounded by remaining wall cap, heartbeat) evolve autonomously in SQLite. Quality-gate thresholds stay in enforce code (L1) | No evolution direction is permanently forbidden, but cost risk stays owner's call; tuning stays autonomous |
| D7 | Durable SQLite storage is the single source of truth for engine state: tasks/checkpoints, signals, candidates, patches, approvals, cursor offsets, watch state, audit. `signals.jsonl` stays append-only ingress with offset cursor; control spool is the only operator write path. Envelope files (`caps.yaml`, `routing.json`) remain git-tracked and change only through approval + apply/PR flow | One transaction covers task and decision state; envelope changes keep git audit and rollback |
| D8 | Code lives in `apps/mcness`; dstack only updates the submodule pointer plus docs and `dstack-mode` | Avoid premature abstraction package before a second harness exists |
| D9 | Files that stay: L2 benchmark suite/anchors, L3 artifacts (`AGENTS.md`, skills, extensions), and `export` snapshots | Benchmarks are git-tracked ground truth; artifacts are deploy targets |
| D10 | `~/.pi/agent/models.json` is a read-only provider catalog; `auth.json` is never copied into engine storage. `mcrouter` extension remains for interactive pi sessions; engine has its own `ModelRouter` port of the same policy | Zero duplicated credentials; same providers as pi CLI; no coupling to extension runtime |
| D11 | Operator surface: one `mcness` CLI (`start`, `stop`, `status`, `dashboard`, `approvals`, `approve <id>`, `reject <id>`, `export`) plus the local dashboard. Approval actions exist in both CLI and dashboard. Dev tooling moves to `package.json` scripts (`test`, `bench`, `reflect`, `doctor`) | CLI works over Termux/SSH; dashboard makes approvals convenient; owner-only check is the OS user plus loopback bind |
| D12 | Cutover is a full swap, no dual-run: legacy pipeline removed after behavior parity is proven. One-time idempotent import of unprocessed signals + deferred backlog from JSONL to SQLite with cursor; applied patch history read from git metadata; old reports archived | Two concurrent writers create regressions; behavior parity matters, not preservation of dead implementation tests |
| D13 | Benchmark runs as a durable task with atomic rerun on crash; no partial result cache | Bench is 5 deterministic child-process tasks with no LLM calls; checkpointing adds state for seconds of savings |
| D14 | `evolution/routing.json` is seeded once by expanding `models.json` + `~/.pi/agent/mcrouter.json` (`mcrouter/auto` → concrete primary + fallbacks + key pools + cooldown); all routing changes are owner-gated and applied through the PR flow | Removes the hidden indirection; routing becomes reviewable and rollbackable like caps |
| D15 | Publish automation stays a durable task chain: `gate → smoke → apply → publish(mcness PR) → publish(dstack PR) → deploy → prune`; open PR state stored in SQLite so restart resumes without duplicate PRs; fail-closed stops daemon with resumable state; `rollback` and `worktree-gate` kept | Owner-approved publish flow (2026-12-31) protects the riskiest window; durable state removes duplicate-PR risk |
| D16 | Dashboard retained as `mcness dashboard` (port 3110, zero-dep): reads SQLite read-only + logs; approve/reject buttons write spool requests. `statechart.ts` + `cycle-state.json` deleted. `scripts/mcness.mjs` replaced by new CLI. Approvals apply only to envelope-increasing changes; L3 patches stay autonomous via gate + PR review | Durable task phases replace the hand-rolled state snapshot; one operator surface for viewing and approving |
| D17 | `McnessLifecycle.tla` updated to model durable phases, owner approval, and crash-resume; TLC remains part of DoD | L1 formal artifacts must not go stale silently |

### Amendment to L1 stance

`PROPOSAL-001` / `ADR-001` treated `evolution/constitution/caps.yaml` and `models.json` routing as
immutable L1. Under D6 + D14, caps and routing become an owner-gated envelope kept in git-tracked files
(`evolution/constitution/caps.yaml`, `evolution/routing.json`): safe-direction cap changes are autonomous,
cost/rate-increasing changes require an owner-approved signal, and every envelope change goes through the
apply/PR flow for audit and rollback. Enforcement code (`evolution/builder/enforce/`), anchors, the
add-only L2 bench, and quality-gate thresholds remain constrained as before.

---

## 5. Architecture

```
                        per machine (local-first)
┌──────────────────────────────────────────────────────────────────────┐
│  mcness daemon (pi-durable Harness, SQLite storage, sole writer)     │
│                                                                      │
│  Trigger coordinator ──durable sleep──► idle 15m / turns 20 / 6h     │
│         │                                min-gap 2m (from caps.yaml)  │
│         ▼                                                            │
│  Durable task graph:                                                 │
│    reflect → cluster → propose → admit → gate → smoke →              │
│    apply → publish(mcness PR) → publish(dstack PR) → deploy → prune  │
│         │                                                            │
│         └─ envelope change? ──pending approval──► owner              │
│            (mcness approve/reject or dashboard buttons)              │
│                                                                      │
│  State in SQLite: tasks/checkpoints, signals, candidates, patches,   │
│                   approvals, cursors, watch state, audit             │
└───────────────┬────────────────────────────────┬─────────────────────┘
                │ ingress adapter (pi CLI)       │ egress adapter (pi CLI)
                ▼                                ▼
   ~/.pi/agent/sessions/*.jsonl        ~/.pi/agent/{AGENTS.md,skills,extensions}
   + .pi/swarm/teams/**/sessions/**    + dstack mirror / deploy
                │
                ├─ ~/.mcness/signals.jsonl (append-only ingress + offset)
                ├─ ~/.mcness/control/ (approve/reject/stop requests)
                └─ evolution/{constitution/caps.yaml,routing.json} (envelope, git)
```

### Task and state mapping

| Current component | Target |
|---|---|
| `watch.ts` / `watch-core.ts` (daemon, triggers, locks) | Durable sleep + trigger task; lock files deleted; triggers read `min_gap` from `caps.yaml` |
| `reflect.ts` / `reflect-core.ts` | Durable task; reads pi session JSONL via ingress adapter, appends `signals.jsonl`, engine ingests with cursor into SQLite |
| `cluster.ts` | Durable task with pure core unchanged |
| `strategy/propose-llm.ts`, `propose-swarm.ts`, `coherence.ts` | Direct pi-ai calls via Durable Harness + `ModelRouter`; 3-role Researcher→Planner→Reviewer as three direct calls; pure validation cores retained |
| `enforce/admit.ts`, `gate.ts`, `apply.ts`, `publish.ts`, `rollback.ts`, `deploy.ts`, `prune.ts`, `worktree-gate.ts` | Durable tasks with checkpoints; pure logic retained; open PR state in SQLite |
| `enforce/smoke.ts` | Durable task invoking headless `pi -p` in a temp sandbox via adapter |
| `statechart.ts` + `evolution/reports/cycle-state.json` | Deleted; durable task phases + checkpoints replace it |
| `dashboard.ts` | Retained as `mcness dashboard`; reads SQLite read-only; approve/reject writes control spool |
| `scripts/mcness.mjs` | Replaced by `mcness` CLI; dev commands become `package.json` scripts |
| `~/.mcness/signals.jsonl`, audit JSONL | Signals JSONL stays append-only ingress (cursor in SQLite); audit becomes SQLite; JSONL audit dual-write removed; `mcness export` outputs snapshots |
| `evolution/constitution/caps.yaml` | Stays git-tracked envelope file; safe-direction autonomous, cost/rate-increasing needs owner approval; change history in SQLite + git |
| `evolution/constitution/models.json` | Provider catalog read-only; routing fields move to `evolution/routing.json` |
| `evolution/routing.json` (new) | Owner-gated envelope seeded from `models.json` + `~/.pi/agent/mcrouter.json`; changes via approval + PR flow |
| `evolution/constitution/formal/McnessLifecycle.tla` | Updated to durable lifecycle + approval + crash-resume; TLC test retained |
| `evolution/bench/**`, anchors | Stay files, L2 add-only; bench runs as durable task with atomic rerun |
| `evolution/artifacts/**`, `AGENTS.md` | Stay L3 targets |

### Model and credential resolution

1. Build providers from the read-only catalog `~/.pi/agent/models.json` via pi-ai `createProvider`
   (baseUrl, API type, model list); no `pi-coding-agent` runtime.
2. Load credentials from `~/.pi/agent/auth.json` through a file-backed pi-ai `CredentialStore`; fall back
   to standard pi-ai environment variables. Keys are never copied into SQLite or logs.
3. Resolve routing (`primary`, `fallbacks`, `timeout_seconds`) from `evolution/routing.json`; first-run
   seed expands `mcrouter/auto` using `~/.pi/agent/mcrouter.json` (concrete primary, fallbacks, key pools,
   cooldown). `ModelRouter` implements the ported retry/fallback/key-pool policy in-process.
4. Routing changes require owner approval and flow through apply/PR; `mcrouter` extension stays unchanged
   for interactive pi sessions.

---

## 6. Migration Plan and Definition of Done

Staged delivery is in `PLAN.md` (V3-1 through V3-8). Each stage ends on a green test suite. The durable engine lands under `evolution/engine/` until V3-8 cutover.

### Cutover strategy

- No dual-run. Build the durable engine in place, port the existing pure logic, and swap only when behavior
  parity is proven by the test suite.
- One-time idempotent import: unprocessed signals + deferred backlog from `~/.mcness/signals.jsonl` into
  SQLite with dedup by signal hash and offset cursor; applied patch history stays in git metadata; old
  reports remain as archive.
- Remove the legacy pipeline, lock files, `statechart.ts`/`cycle-state.json`, and `scripts/mcness.mjs` in
  the same change that lands the cutover.

### Definition of Done

1. Behavior-parity tests: tests for deleted internals (`statechart`, locks, JSON dashboard, runner) are
   removed or replaced by tests asserting the same observable behavior against the durable engine
   (trigger, ingest+dedup, quality gate, approval, caps, apply→publish→rollback, deploy, read-only
   dashboard, TLC).
2. New tests prove crash-resume:
   - process killed between gate → apply → publish → deploy resumes to the correct final state without
     duplicate PRs or duplicate side effects;
   - process killed mid-propose resumes the run without duplicate side effects;
   - no lock files involved.
3. Owner approval works end-to-end via both CLI and dashboard for envelope-increasing changes (raise cap,
   lower `min_gap`, change routing): request → control spool → durable control task → approval recorded →
   apply/PR. Reject leaves files unchanged. Safe-direction and operational changes proceed autonomously.
4. One real end-to-end cycle runs through the daemon (trigger through deploy) and is recorded in SQLite.
5. Legacy artifacts deleted: `watch.lock`, `cycle.lock`, watcher loop, `statechart.ts`,
   `cycle-state.json`, `scripts/mcness.mjs`, JSONL audit dual-write.
6. Operator CLI (`mcness start|stop|status|dashboard|approvals|approve|reject|export`) exists and is
   smoke-tested; dashboard serves read-only SQLite views and approval actions via spool.
7. `package.json` exists with exact-pinned `@earendil-works/pi-durable@1.12.0` and
   `@earendil-works/pi-ai@1.12.0`, Node `>=22.19.0`, and scripts `test`, `bench`, `reflect`, `doctor`.
8. `McnessLifecycle.tla` updated for the durable lifecycle and TLC passes.
9. Publish parity: one gated patch = one mcness PR + one dstack PR, merge, deploy after both merged,
   fail-closed on fatal errors, rollback resolves rebased commit via metadata.

### Assumptions

- Trigger defaults preserved as initial evolvable values: idle 15m, turns 20, fallback 6h, min-gap 2m
  (read from `caps.yaml`; the earlier 10m figure was stale).
- `signals.jsonl` stays append-only ingress; one-time import uses hash dedup + offset cursor.
- Approval blocks only that mutation; other cycles continue under current caps.
- Bench = 5 deterministic child-process tasks (3 suite files + replay + holdout) with no LLM calls; crash
  reruns atomically.
- Dashboard binds `127.0.0.1` only; approval actions write atomic request files to the control spool.

### Accepted risks

- `@earendil-works/pi-durable` is experimental and its API may change between releases; pin exact
  versions (1.12.0) and upgrade deliberately.
- New dependency footprint: pi-durable pulls `diff`, `chord`, `pi-ai`, `photon`, `pi-images`, `pi-schema`,
  `pi-codemode`, `pi-telemetry`; requires Node `>=22.19.0` (verified on Node 26.15.1 in Termux).
- Moving caps/routing into an owner-gated envelope changes the constitution boundary; recorded in the
  amendment above. Envelope changes rely on OS-user + loopback trust for the local dashboard/CLI.
- TLA+ model maintenance adds work whenever lifecycle phases change.

---

## 7. Open Items Deferred

- Pi Roam adapter: ingress via thin bridge plugin writing a normalized spool; egress to user config and
  generated plugins (base Roam untouched).
- Harnesses beyond pi CLI.
- Remote or authenticated dashboard/UI surface.
- Cross-machine synchronization or federation.
