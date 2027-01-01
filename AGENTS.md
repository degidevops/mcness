# AGENTS.md — project rules for agents working in mcness
You are an agent editing the **mcness** project (self-evolving harness for pi coding agents). Goal of the project: a harness that evolves its own environment, prompts, and extensions (never model weights) under a locked constitution, while staying completely comprehensible to the model.
## Commands
- `node --version` (Node 22+ required) · `npm test` (`evolution/{ledger,bench,builder,core,engine}/test/`)
- Run benchmark: `node evolution/builder/run-bench.ts`
- Run durable engine daemon: `node evolution/engine/cli.ts daemon`
- Operator CLI: `node evolution/engine/cli.ts start|stop|status|export|approvals|dashboard`
## Architecture map
- `SPEC.md` — architectural spec for self-evolution (L1/L2/L3 layers, durable engine, caps, metrics)
- `PLAN.md` — v3 delivery record V3-1…V3-8 & DoD criteria
- `specs/self-evolving-harness.md` — owner-approved contract and rationale
- `evolution/ledger/core.ts` — pure signal schema, classification, hashing, validators
- `evolution/builder/reflect*.ts` — out-of-band Pi transcript reflector (signals + pending turns)
- `evolution/` — ledger, constitution (L1), bench (L2), builder (pure cores), engine (durable SQLite tasks), reports
- `evolution/core/` — portable model gateway, routing, swarm core; `evolution/adapters/pi/` — Pi adapter
## Hard constraints (each has a reason — do not remove, only amend with evidence)
1. Never let the work-session agent apply patches to the harness. Reason: maker ≠ reviewer; in-band changes cannot be evaluated cleanly.
2. L1 (`evolution/constitution/`, `evolution/builder/enforce/`) is owner-only. Agent may propose, never write. Reason: no self-granted authority.
3. L2 (`evolution/bench/`) is add-only; never delete or weaken a task, grader or anchor. Reason: removing anchors makes the evaluator always-pass.
4. Apply a patch only if suite + replay + holdout show no decrease and the triggering failure improves. Reason: 55% of "good" proposals regress other cases.
5. Every applied patch = one commit with metadata and an updated model-facing description; `AGENTS.md` stays under 60 lines. Reason: the model must still understand its harness.
6. Caps from `evolution/constitution/caps.yaml` are hard stops. Reason: autonomous loops otherwise re-run benchmarks unbounded.
7. Specs and plans are written in English; conversation with the owner may be in Indonesian. Reason: artifacts must be readable by any agent.
## Pointers
- Contract and 9-round decision log: `specs/self-evolving-harness.md`
- Acceptance criteria AC-1…AC-6: `specs/self-evolving-harness.md` §Acceptance Criteria
- Ledger schema: `evolution/ledger/SCHEMA.md`
- Porting and upstream pins: `docs/PORTING.md`, `docs/UPSTREAM.md`
## Decision log (append, never rewrite)
- 2026-12-24 — L6 spec drafted as three layers (L1 locked / L2 add-only / L3 free via gate); out-of-band builder; hard caps; staged DoD A→C→B. Source: `specs/self-evolving-harness.md`.
- 2026-12-24 — Owner **approved** the L6 contract incl. the four inferred defaults. Next: EV-1.
- 2026-12-24 — **EV-1 delivered**: signal recorder extension, ledger schema, 11 tests passing, zero-behavior-change verified. Next: EV-2.
- 2026-12-24 — **EV-2 delivered**: benchmark runner, baseline recorded, suite/replay/holdout, anchors, and add-only tests. Next: EV-3.
- 2026-12-24 — **EV-3 delivered**: builder pipeline, signal clustering, L3 proposal, admission control, evaluation gate, apply, rollback, caps enforcement, 7 builder tests. Next: EV-4.
- 2026-12-25 — **EV-4 delivered**: coherence review, per-cycle report, DoD C/B validators, 13 builder tests passing. Next: real cycles to reach DoD A/C/B.
- 2026-12-25 — **Watcher daemon delivered**: `watch-core.ts` + `watch.ts` tails ledger checkpoints out-of-band; auto-spawned via `signal-recorder` on `session_start` with pidfile locks; 33 tests passing.
- 2026-12-25 — **Pivot to pure mcness delivered**: purged legacy elicitation artifacts; renamed repo and project to `mcness`; added self-evolution architecture benchmark; anchors v2; 33 tests passing.
- 2026-12-25 — **G1 delivered**: global ledger path abstraction (`~/.mcness/signals.jsonl`), symlink to `~/.pi/agent/extensions/mcness-recorder`, 36 tests passing. Next: G2.
- 2026-12-25 — **G2 delivered**: Model routing & LLM proposal synthesizer (`models.json`, `ProposalSynthesizer` adapter, `HeadlessPiSynthesizer` with fallback routing), 42 tests passing. Next: G3.
- 2026-12-25 — **G3 delivered**: Multi-artifact validator (`validate-artifact.ts`, skill frontmatter + extension syntax check) and sandbox smoke tester (`smoke.ts`), gate integrated, 48 tests passing. Next: G4.
- 2026-12-25 — **G4 delivered**: Global deployer (`deploy.ts` syncs to `~/.pi/agent/{skills,extensions}` + non-blocking notification broadcast), pruning lifecycle (`prune.ts` utility tracker), updated caps.yaml (min-gap 45m, 1 patch/cycle, 6 cycles/day), 50 tests passing. Full v2 Roadmap Delivered!
- 2026-12-27 — **Dashboard delivered**: Zero-dependency local web dashboard at `evolution/builder/dashboard.ts` on port 3110; displays backlog, in-flight status, applied patches, caps, and live logs; 52 tests passing.
- 2026-12-27 — **Runtime verification delivered**: Sandboxed headless pi verification for extensions and skills in `smoke.ts`; rejects runtime errors or parse failures; 53 tests passing.
- 2026-12-27 — **Statecharts delivered**: HFSM lifecycle engine (`statechart.ts`), persistent state snapshots (`cycle-state.json`), dead PID crash recovery, and live dashboard integration; 56 tests passing.
- 2026-12-27 — **Formal verification delivered**: Canonical TLA+ specification (`McnessLifecycle.tla`), TLC proof of 5 constitutional invariants, `statechart` skill Mermaid extraction, and `verify-formal-mcness-lifecycle` skill; 57 tests passing.
- 2026-12-27 — **Swarm integration delivered**: 4 pillars completed (swarm-aware signal ingestion, SwarmProposalSynthesizer 3-agent pipeline with fallback, worktree-isolated evaluation gate, and swarm agent artifact validation/deployment); 65 tests passing.
- 2026-12-28 — **Session reflection delivered**: Out-of-band transcript reflection (`reflect-core.ts`, `reflect.ts`) ingesting capability denials & implicit corrections regardless of `--no-extensions`; 71 tests passing.
- 2026-12-29 — **Signal recorder eliminated (delivered)**: Removed `.pi/extensions/signal-recorder/` + `~/.pi/agent/extensions/mcness-recorder` symlink; pure ledger core moved to `evolution/ledger/core.ts`; watcher triggers now come from out-of-band transcript reflection (`pendingTurns`, idle/turns/fallback, 10m min-gap); 72 tests passing.
- 2026-12-29 — **Product hardening delivered**: Child-process bench isolation, path/notification rollback, LKG atomicity, policy-before-caps admission, extension static safety, reflect persistence/swarm/global state, deterministic report metrics, dashboard XSS/PID/home fixes, and regression tests; 74 tests passing.
- 2026-12-30 — **Swarm + dstack integration delivered**: pi-swarm-suite env/session context ingestion, production 3-agent synthesizer default with Headless fallback, strict agent-spec validation, dstack mirror deletions + `PI_AGENT_DIR` sync; 79 tests passing. Source: owner audit.
- 2026-12-30 — **Formal model + verification sync delivered**: TLA+ lifecycle model updated for entry skip paths, failed-recovery abort, policy-before-caps admission, post-deploy patch counting, and stale-lock recovery; TLC pass + 4 break checks; 79 tests passing.
- 2026-12-30 — **Cross-platform runner CLI delivered**: `scripts/mcness.mjs` controls doctor/test/prove/bench/reflect/cycle and background watcher/dashboard start/stop/restart/status/logs with safe dry-run default, PID/lock cleanup, and 4 tests; 83 tests passing.
- 2026-12-30 — **Backlog scheduler fix**: watcher persists deferred backlog and retriggers after min-gap; cycle stops synthesizing at per-cycle candidate cap and reports `deferred_count`; dashboard shows watcher mode/deferred backlog and ignores stale dead-PID snapshots; 87 tests passing. Source: owner backlog report.
- 2026-12-30 — **Apply-mode synthesis fix + quality gate + mcrouter extension delivery**: prompt/Researcher read `sample_details`; failed cycles preserve deferred backlog; `strategy/quality.ts` enforces evidence grounding and rejects ungrounded/boilerplate proposals; headless workers load configured provider extensions explicitly (`models.json` `extensions`, `--no-session`); 94 tests passing. Source: live apply test.
- 2026-12-30 — **Backlog resilience delivered**: evidence prefilter + prioritization, per-signature retry backoff with evidence-hash retry, abortable async per-cluster synthesis with timeout and live heartbeat/logs, `skipped_count`; 97 tests passing. Source: stuck-cycle diagnosis (m04573).
- 2026-12-30 — **Owner-authorized caps relaxation**: `caps.yaml` wall 30→120m, candidates 100→500, min-gap 10→2m; `watch.ts` reads min-gap from caps; 98 tests passing. Source: owner instruction (m04778).
- 2026-12-31 — **PR publish automation delivered**: `enforce/publish.ts` publishes each gated patch as one `mcness` PR (`evolve/<patch-id>`, apply + metadata commits) then one `dstack` PR (mirror artifacts + `apps/mcness` gitlink), merge `--rebase --delete-branch`, fail-closed with one network retry, watcher stops on fatal; deploy only after both merged; rollback resolves rebased patch commit by metadata; 101 tests passing. Source: owner approval (m04950–m04951).
- 2027-01-01 — **v3 durable engine cutover delivered**: pi-durable + SQLite sole writer, durable trigger/reflect/cluster/cycle/control tasks, direct pi-ai propose, envelope approvals via control spool, read-only dashboard, durable TLA+ model (6 invariants), legacy watcher/statechart/runner removed; 145 tests passing.
- 2027-01-01 — **v4 portable core delivered**: harness-agnostic `evolution/core/{model,swarm,adapters}` with direct pi-ai gateway, routing/credentials importer, role/task/worktree/review primitives, and thin `evolution/adapters/pi`; upstream pins and porting guide documented; 153+ tests passing.
