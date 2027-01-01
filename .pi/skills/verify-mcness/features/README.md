# mcness User-Facing Feature Map

This index maps all user-facing and operator-facing capabilities of the `mcness` durable self-evolving harness.

## Features Index

1. [Out-of-Band Session Reflector & Ledger](./ledger-reflector.md) — Out-of-band transcript reflection of tool errors, rework, capability denials, and corrections into the append-only ledger.
2. [Benchmark Runner & Add-Only Evaluation](./benchmark-runner.md) — Deterministic evaluation of suite, replay, and holdout tasks under constitutional anchor invariants.
3. [Durable Engine Tasks](./durable-engine.md) — pi-durable + SQLite single-writer engine running ingest, control, trigger, reflect, cluster, and the resumable evolution cycle.
4. [Live Web Dashboard](./web-dashboard.md) — Read-only local HTTP dashboard showing approvals, signals, and daemon heartbeat; actions write the control spool only.
5. [Formal TLA+ Durable Lifecycle](./durable-formal.md) — TLC-checked model of durable phases, owner approval, crash-resume, caps, and no duplicate side effects.
6. [Multi-Agent Swarm Integration & dstack Bridge](./swarm-integration.md) — 3-agent proposal synthesizer, pi-swarm worker ingestion, worktree benchmark gate, agent validation, and dstack mirror/sync deployment.
7. [Operator CLI](./operator-cli.md) — `mcness` CLI for start/stop/status/export/approvals/approve/reject/dashboard/daemon/doctor with read-only state access and control spool writes.
8. [Proposal Quality Gate](./quality-gate.md) — Deterministic anti-boilerplate, concrete-detail, and evidence-grounding checks across synthesis and artifact validation.
9. [PR Publish Automation & Rebase-Safe Rollback](./publish-automation.md) — One `mcness` PR plus one `dstack` PR per gated patch, rebase merge, fail-closed stop, deploy only after both merges, and metadata-based rollback.
