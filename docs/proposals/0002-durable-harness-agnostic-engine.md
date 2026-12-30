# PROPOSAL-002: Durable Harness-Agnostic Self-Evolution Engine on pi-durable

- **Author**: mcness Core Team (grill session with Owner @degidevops)
- **Created**: 2026-12-30
- **Status**: Proposed — decisions locked, implementation not started
- **Target**: mcness v3.0.0
- **Supersedes**: parts of `PROPOSAL-001` and `ADR-001` (orchestration, reasoning runtime, state storage, caps governance)

---

## 1. Executive Summary

Replace the imperative mcness builder with a durable engine built on `@earendil-works/pi-durable`.
Every phase of the evolution lifecycle becomes a Durable task with checkpoints, the engine's mutable state
moves into one SQLite Durable storage, and reasoning runs on a Durable `Harness` backed by `pi-ai`
instead of shelling out to headless `pi -p` (which remains only as the artifact smoke test).

The engine keeps a harness-neutral adapter boundary (`ingress` / `egress`). The first and only adapter in
this scope is **pi CLI**. Pi Roam and other harnesses are deliberately deferred, but the boundary is shaped
so adding them does not require reworking the core.

---

## 2. Motivation

Current mcness (`evolution/builder/`) has three structural weaknesses:

1. **Crash fragility** — the riskiest window (gate → apply → deploy → prune) is protected only by
   `watch.lock` / `cycle.lock` files and a daemon loop. A process death mid-cycle leaves no resumable
   checkpoint and risks partial deployment.
2. **Tight coupling to the pi binary** — synthesis, swarm proposal, coherence, and smoke tests all execute
   `pi -p --model ...`. The engine cannot reason without a pi CLI install, and reimplements retries/timeouts
   the Durable Harness already provides.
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
  trigger → reflect → cluster → propose → admit → gate → smoke → apply → deploy → prune.
- Engine-owned state in Durable SQLite storage; single `mcness` CLI.
- Owner-approved cap raises via durable signals.
- Parity with existing mcness behavior, proven by existing tests plus new crash-resume tests.
- Legacy pipeline, watcher loop, and lock files deleted after parity is proven.

### Non-goals

- Pi Roam adapter (ingress and egress).
- Any harness other than pi CLI.
- Roam plugin / UI for control.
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
| D2 | Local-first per machine; one engine per machine, SQLite local, no server | Transcripts are sensitive; zero infrastructure; Durable's local single-storage mode fits |
| D3 | Engine is a standalone daemon, not a Roam plugin | pi CLI evolution must not depend on Roam liveness |
| D4 | Entire lifecycle is Durable tasks; `watch.lock` / `cycle.lock` and ad-hoc watcher loop removed | Crash safety in the gate→apply→deploy window is the main win |
| D5 | Durable Harness (pi-ai models) performs all LLM reasoning; headless `pi -p` only for artifact smoke tests | Removes engine dependency on pi binary while keeping artifact validation against real pi |
| D6 | All cap values may evolve; raising an envelope requires an owner-approved signal; operational values (signal threshold, idle/turns/interval, backoff, quotas) evolve autonomously | No evolution direction is permanently forbidden, but large cost risk remains owner's call |
| D7 | Durable SQLite storage is the single source of truth for engine state: signals, caps + change history, audit, watch state, task checkpoints | One transaction covers caps and mutation decision; no dual-write |
| D8 | Code lives in `apps/mcness`; dstack only updates the submodule pointer plus docs and `dstack-mode` | Avoid premature abstraction package before a second harness exists |
| D9 | Files that stay: L2 benchmark suite/anchors, L3 artifacts (`AGENTS.md`, skills, extensions), and `export` snapshots | Benchmarks are git-tracked ground truth; artifacts are deploy targets |
| D10 | Model providers/credentials reuse `~/.pi/agent/models.json` + `auth.json`, env vars as fallback; `primary`/`fallbacks`/timeouts become evolvable Durable state | Zero duplicated credentials; same providers as pi CLI |
| D11 | Operator surface is one `mcness` CLI: `start`, `stop`, `status`, `approvals`, `approve <id>`, `reject <id>`, `export` | Works over Termux/SSH; owner-only check is the OS user; no server UI |
| D12 | Cutover is a full swap, no dual-run: legacy pipeline removed after parity is proven | Two concurrent writers to the same artifacts create regressions and maintenance cost |

### Amendment to L1 stance

`PROPOSAL-001` / `ADR-001` treated `evolution/constitution/caps.yaml` as immutable L1. Under D6 caps become
engine state that evolves; only *raising* an envelope value requires an owner approval signal. Enforcement
code (`evolution/builder/enforce/`), anchors, and the add-only L2 bench remain constrained as before.

---

## 5. Architecture

```
                        per machine (local-first)
┌──────────────────────────────────────────────────────────────────────┐
│  mcness daemon (pi-durable Harness, SQLite storage)                  │
│                                                                      │
│  Trigger coordinator ──durable sleep──► idle 15m / turns 20 / 6h     │
│         │                                min-gap 10m                  │
│         ▼                                                            │
│  Durable task graph:                                                 │
│    reflect → cluster → propose → admit → gate → smoke →              │
│    apply → deploy → prune                                            │
│         │                                                            │
│         └─ cap raise? ──signal──► owner (mcness approve/reject)      │
│                                                                      │
│  State in SQLite: signals, caps + history, audit, watch state,       │
│                   task checkpoints                                   │
└───────────────┬────────────────────────────────┬─────────────────────┘
                │ ingress adapter (pi CLI)       │ egress adapter (pi CLI)
                ▼                                ▼
   ~/.pi/agent/sessions/*.jsonl        ~/.pi/agent/{AGENTS.md,skills,extensions}
   + .pi/swarm/teams/**/sessions/**    + dstack mirror / deploy
```

### Task and state mapping

| Current component | Target |
|---|---|
| `watch.ts` / `watch-core.ts` (daemon, triggers, locks) | Durable sleep + trigger task; lock files deleted |
| `reflect.ts` / `reflect-core.ts` | Durable task; reads pi session JSONL via ingress adapter, commits signals to storage |
| `cluster.ts` | Durable task with pure core unchanged |
| `strategy/propose-llm.ts`, `propose-swarm.ts`, `coherence.ts` | Durable Harness + pi-ai models; pure validation cores retained |
| `enforce/admit.ts`, `gate.ts`, `apply.ts`, `deploy.ts`, `prune.ts` | Durable tasks with checkpoints; pure logic retained |
| `enforce/smoke.ts` | Durable task invoking headless `pi -p` in a temp sandbox |
| `~/.mcness/signals.jsonl`, audit JSONL | Imported once into Durable storage; JSONL becomes `mcness export` output |
| `evolution/constitution/caps.yaml` | Values become Durable state with change history; envelope raises need owner signal |
| `evolution/constitution/models.json` | Fallback chain becomes evolvable Durable state; credentials via pi user config / env |
| `evolution/bench/**`, anchors | Stay files, L2 add-only |
| `evolution/artifacts/**`, `AGENTS.md` | Stay L3 targets |

### Model and credential resolution

1. Read provider configuration and credentials from `~/.pi/agent/models.json` and `~/.pi/agent/auth.json`
   when present.
2. Fall back to standard pi-ai environment variables.
3. Resolve `primary`, `fallbacks`, and timeout values from Durable state (initialized from the current
   `models.json` values), so model routing can evolve like other operational caps.

---

## 6. Migration Plan and Definition of Done

### Cutover strategy

- No dual-run. Build the durable engine in place, port the existing pure logic, and only swap when parity
  is proven by the test suite.
- Remove the legacy pipeline and lock files in the same change that lands the cutover.

### Definition of Done

1. All existing mcness tests pass against the durable engine (`node --test`).
2. New tests prove crash-resume:
   - process killed between gate → apply → deploy resumes to the correct final state;
   - process killed mid-propose resumes the run without duplicate side effects.
3. Owner approval signal for raising a cap envelope works end-to-end via `mcness approvals` /
   `mcness approve|reject`.
4. One real end-to-end cycle runs through the daemon (trigger through deploy) and is recorded in Durable
   state.
5. `watch.lock`, `cycle.lock`, and the legacy impure pipeline code are deleted.
6. Operator CLI (`mcness start|stop|status|approvals|approve|reject|export`) exists and is smoke-tested.

### Assumptions

- Existing trigger defaults are preserved as initial evolvable values: idle 15m, turns 20, fallback 6h,
  min-gap 10m.
- Existing `~/.mcness/` signals and audit are imported once into Durable storage; from then on files are
  export only.
- Approval of a cap raise blocks only that mutation; other cycles continue under current caps.
- `mcness` gains a `package.json` with exact-pinned pi-durable dependencies; tests remain `node --test`.

### Accepted risks

- `@earendil-works/pi-durable` is experimental and its API may change between releases; pin exact
  versions and upgrade deliberately.
- New dependency footprint: pi-durable pulls `pi-ai`, `chord`, `pi-schema`, `pi-codemode`,
  `pi-telemetry`; Node runtime requirements must be verified against current Termux environment.
- Moving caps from L1 files into evolvable Durable state changes the constitution boundary; recorded in
  the amendment above.

---

## 7. Open Items Deferred

- Pi Roam adapter: ingress via thin bridge plugin writing a normalized spool; egress to user config and
  generated plugins (base Roam untouched).
- Harnesses beyond pi CLI.
- UI control surface (Roam plugin or otherwise).
- Cross-machine synchronization or federation.
