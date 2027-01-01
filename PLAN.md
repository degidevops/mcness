# PLAN.md — mcness v3 Implementation Plan

Source: `docs/proposals/0002-durable-harness-agnostic-engine.md` (decisions D1–D17 locked 2026-12-31).
Target: mcness v3.0.0. Baseline before V3-1: 101 tests via `node --test`.
v2 (G1–G4) is delivered. V3-1–V3-8 are delivered (2027-01-01); this file remains the v3 delivery record.

Rule for every stage: land on a green test suite before starting the next. Do not run the old watcher and the new daemon against the same artifacts at the same time.

New code lives under `evolution/engine/` until cutover. Pure cores under `evolution/builder/` and `evolution/ledger/` stay and are imported. The old daemon, locks, statechart, and `scripts/mcness.mjs` go away only in V3-8.

---

## 1. Stage breakdown

### V3-1. Package and storage

Introduce `package.json` with exact pins `@earendil-works/pi-durable@1.12.0` and `@earendil-works/pi-ai@1.12.0`, `engines.node >=22.19.0`, `"type": "module"`, and scripts `test`, `bench`, `reflect`, `doctor`. Existing tests keep running through `npm test`.

Open Durable SQLite as the sole writer. A second handle may open read-only. Control spool schema: atomic JSON files in `~/.mcness/control/` with `{id, action, payload, ts}`. No pipeline change.

**Files:** `package.json`, `evolution/engine/storage.ts`, `evolution/engine/spool.ts`, `evolution/engine/test/storage.test.ts`.

**Gate:** `npm test` stays green on the current suite. Storage tests prove writer, read-only viewer, reopen after kill, and spool write/read. CLI and dashboard are not in this stage.

### V3-2. Ingress, ingest, routing seed

Pi CLI ingress adapter lists session JSONL under `~/.pi/agent/sessions/` and `.pi/swarm/teams/**/sessions/**`. Ingest reads `~/.mcness/signals.jsonl` with a byte-offset cursor in SQLite and dedups by signal hash. One-time import is idempotent.

Seed `evolution/routing.json` by expanding `evolution/constitution/models.json` plus `~/.pi/agent/mcrouter.json` (`mcrouter/auto` becomes concrete primary, fallbacks, key pools, cooldown). `models.json` stays a provider catalog. `auth.json` is never copied. `ModelRouter` ports retry, fallback, key-pool, and cooldown in-process. No live LLM calls in this stage.

**Files:** `evolution/engine/adapters/pi-cli.ts`, `evolution/engine/ingest.ts`, `evolution/engine/routing.ts`, `evolution/engine/model-router.ts`, `evolution/routing.json`, tests under `evolution/engine/test/`.

**Gate:** ingest twice yields the same rows. Cursor resumes after crash. Routing seed is deterministic from the two source files. ModelRouter unit tests cover fallback and cooldown without network.

### V3-3. Operator CLI skeleton

`mcness` binary: `start`, `stop`, `status`, `export`. `start` launches the daemon as the SQLite writer. `status` and `export` open SQLite read-only. `stop` writes a spool request. PID and logs live under `.mcness-run/`. Default start is dry-run, matching the old runner.

Dashboard process binds `127.0.0.1:3110` and renders an empty or storage-backed read-only page. No approval buttons yet.

**Files:** `evolution/engine/cli.ts`, `evolution/engine/daemon.ts`, `evolution/engine/dashboard.ts` (stub), `evolution/engine/test/cli.test.ts`.

**Gate:** CLI smoke for start/status/stop/export. Dashboard refuses non-loopback binds. Opening SQLite from CLI or dashboard with a write flag fails the test.

### V3-4. Trigger, reflect, cluster

Replace `watch.ts` trigger math with a durable sleep task: idle 15m, turns 20, fallback 6h, `min_gap` from `caps.yaml` (2m). Reflect and cluster become durable tasks that call the existing pure cores (`reflect-core.ts`, `cluster.ts`, `cluster-attempts.ts`). Signals still append to `signals.jsonl`. The engine then ingests via the V3-2 cursor.

Do not delete `watch.ts` yet. The new daemon is the only process started by `mcness start`.

**Files:** `evolution/engine/tasks/trigger.ts`, `evolution/engine/tasks/reflect.ts`, `evolution/engine/tasks/cluster.ts`, ported tests from `watch.test.ts` and `reflect.test.ts`.

**Gate:** trigger, ingest, and cluster behavior matches the old tests. No `watch.lock` or `cycle.lock` in the new path.

### V3-5. Propose, admit, gate, smoke, bench

3-role synthesis (Researcher, Planner, Reviewer) becomes three direct pi-ai calls through the Durable Harness and `ModelRouter`. Keep `quality.ts`, `coherence.ts`, and `prompt.ts`. `HeadlessPiSynthesizer` remains only as a test double if needed. Production propose does not spawn `pi`.

Admit, gate, smoke, and bench wrap existing enforce and `run-bench.ts`. Bench is one durable task. A crash reruns the whole bench. No partial result cache. Smoke still runs headless `pi -p` in a temp sandbox via the pi CLI adapter.

**Files:** `evolution/engine/tasks/propose.ts`, `admit.ts`, `gate.ts`, `smoke.ts`, `bench.ts`, tests ported from `synthesizer.test.ts`, `quality.test.ts`, `propose-swarm.test.ts`, `run-bench.test.ts`, `validator.test.ts`.

**Gate:** quality gate still rejects ungrounded and boilerplate proposals. Bench and smoke tests pass. Propose tests do not spawn `pi -p`.

### V3-6. Apply, publish, deploy, prune, rollback

Durable chain: `gate → smoke → apply → publish(mcness PR) → publish(dstack PR) → deploy → prune`. Open PR ids, branch names, and merge SHAs sit in SQLite. Restart resumes without opening a second PR for the same patch. Fail-closed: daemon stops, state stays resumable, runtime is not deployed. `rollback.ts` and `worktree-gate.ts` stay.

**Files:** `evolution/engine/tasks/apply.ts`, `publish.ts`, `deploy.ts`, `prune.ts`, `rollback.ts`, tests ported from `apply.test.ts`, `publish.test.ts`, `deploy.test.ts`, `worktree-gate.test.ts`, plus new crash-resume tests.

**Gate:** kill between apply and publish, then resume: one mcness PR, one dstack PR, deploy only after both merged. Rollback finds the patch commit from metadata after rebase.

### V3-7. Envelope, approvals, dashboard actions

Envelope files stay git-tracked: `evolution/constitution/caps.yaml` and `evolution/routing.json`. Cost or rate increases (raise a cap, lower `min_gap`, change or add a model) create a pending approval row. Safe-direction cap changes and operational SQLite values proceed without approval. Quality-gate thresholds stay in enforce code.

`mcness approvals` lists pending rows read-only. `mcness approve <id>` and `mcness reject <id>` write the control spool. Dashboard shows the same rows with approve and reject buttons that write the same spool. The daemon ingests spool files as a control task. Reject leaves envelope files unchanged. Approve runs the change through apply and the V3-6 PR flow.

**Files:** `evolution/engine/envelope.ts`, `evolution/engine/tasks/control.ts`, dashboard approval UI, CLI `approvals|approve|reject`, tests for approve, reject, and safe-direction autonomy.

**Gate:** envelope-increasing change is a no-op until approve. Reject is a no-op on files. Dashboard and CLI produce identical spool payloads. Buttons do not open SQLite as a writer.

### V3-8. Formal model and cutover

Update `evolution/constitution/formal/McnessLifecycle.tla` for durable phases, owner approval, and crash-resume. TLC stays in `evolution/bench/test/formal.test.ts`.

Delete in the same change: `watch.lock` / `cycle.lock` usage, watcher loop (`watch.ts`, `watch-core.ts`), `statechart.ts`, `cycle-state.json`, `scripts/mcness.mjs`. Replace tests that targeted those internals with the behavior tests already landed in V3-1–V3-7. Archive old reports. Applied patch history stays in git metadata.

Update `README.md`, `SPEC.md`, `AGENTS.md` decision log, and `docs/GLOSSARY.md`. Point dstack docs at the new CLI only if this submodule pointer is being published.

**Files:** TLA+ and `.cfg`, `evolution/engine/trigger-eval.ts`, deletions listed above, doc updates.

**Gate:** full proposal DoD. TLC pass. One real daemon cycle from trigger through deploy recorded in SQLite. `npm test` green. `mcness start|stop|status|dashboard|approvals|approve|reject|export` smoke-tested. No lock files in the runtime path.

---

## 2. Gate criteria per stage

- **V3-1:** `npm test` equals the pre-change suite plus storage tests. No daemon.
- **V3-2:** ingest is idempotent. `routing.json` is committed and matches seed expansion.
- **V3-3:** CLI and dashboard never write SQLite. Dashboard binds loopback only.
- **V3-4:** trigger and cluster behavior parity. New path has no lock files.
- **V3-5:** propose does not spawn `pi`. Bench crash reruns atomically. Smoke still uses `pi -p`.
- **V3-6:** crash-resume in the publish window creates no duplicate PRs.
- **V3-7:** owner approval is required only for envelope-increasing changes, on both CLI and dashboard.
- **V3-8:** proposal DoD items 1–9. Legacy pipeline gone.

---

## 3. Implementation order

V3-1 → V3-2 → V3-3 → V3-4 → V3-5 → V3-6 → V3-7 → V3-8.

V3-3 can overlap V3-2 after storage exists. V3-7 needs V3-6 because approved envelope changes reuse the PR chain. V3-8 is last because the TLA+ model and the deletions must match the running engine.

Decision coverage: D2 D7 → V3-1. D5 D10 D12 D14 → V3-2. D2 D11 → V3-3. D4 → V3-4. D5 D13 → V3-5. D15 → V3-6. D6 D16 → V3-7. D12 D16 D17 → V3-8.

---

## 4. Cutover checklist (V3-8)

- [x] 1. Behavior-parity tests green against the durable engine.
- [x] 2. Crash-resume tests green (publish window and mid-propose).
- [x] 3. Approval e2e green on CLI and dashboard.
- [x] 4. Durable cycle from trigger through deploy recorded in SQLite in integration tests (live production publish remains owner-triggered).
- [x] 5. Legacy files deleted in the same commit.
- [x] 6. Operator CLI smoke-tested.
- [x] 7. `package.json` pins 1.12.0.
- [x] 8. TLC pass on the updated `McnessLifecycle.tla` (6 invariants, no deadlock).
- [x] 9. Publish parity: one gated patch = one mcness PR + one dstack PR, deploy after both merge, fail-closed, rollback via metadata.

---

## 5. v2 history (delivered)

### G1. Global ledger and path abstraction
Ledger core in `evolution/ledger/core.ts`. Reflector writes `~/.mcness/signals.jsonl`. Watcher reads that path.

### G2. Model routing and LLM proposal synthesizer
`evolution/constitution/models.json`. `propose-llm.ts` via headless `pi -p`. `ProposalSynthesizer` interface.

### G3. Multi-artifact validator and smoke
`validate-artifact.ts`, sandboxed `smoke.ts`, gate requires bench and smoke.

### G4. Global deployer and pruning
`deploy.ts`, `prune.ts`, caps.yaml updates.

v2 follow-ons after G4 (dashboard, statecharts, TLA+, swarm, reflect, recorder removal, publish automation) are recorded in `AGENTS.md`. They remain in `evolution/builder/` until V3-8.
