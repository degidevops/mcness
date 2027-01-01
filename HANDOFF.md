# HANDOFF.md — mcness v3 Durable Engine

Status serah terima arsitektur dan operasi **mcness v3 (Durable Harness-Agnostic Engine)**.

## 1. Status Saat Ini

- **Arsitektur**: `evolution/engine/` memakai `@earendil-works/pi-durable` + SQLite sebagai satu-satunya writer. Tidak ada lock file, watcher loop, atau snapshot JSON lifecycle.
- **Task graph durable**: service ingest, service control, trigger, reflect, cluster, cycle (`propose → admit → bench → gate → apply → publish → deploy → prune`).
- **Trigger**: poll 1 menit; due jika idle 15m, turns 20, fallback 6h, backlog deferred, atau `min_gap_minutes` 2m dari `caps.yaml`.
- **Model routing**: `evolution/engine/models.ts` membaca `~/.pi/agent/models.json` + `~/.pi/agent/auth.json` dan memanggil `pi-ai` langsung. Default `mcrouter/auto`, fallback headless CLI.
- **Envelope & approval**: perubahan yang memperluas envelope (scope/tool/caps/model/konstitusi) wajib approval owner lewat `mcness approve <id>`; L3 patch tetap otonom lewat gate + PR review.
- **Publish**: satu PR `mcness` + satu PR `dstack` per patch lolos gate, merge `--rebase --delete-branch`, deploy hanya setelah keduanya merged, rollback metadata-based, crash-resume tanpa PR ganda.
- **Dashboard**: read-only di `http://127.0.0.1:3110`; tombol approve/reject hanya menulis control spool.
- **Formal**: `evolution/constitution/formal/McnessLifecycle.tla` memverifikasi 6 invariant + deadlock freedom via TLC.
- **Legacy dihapus**: `watch.ts`, `watch-core.ts`, `statechart.ts`, `run-cycle.ts`, `builder/dashboard.ts`, `scripts/mcness.mjs`, lock/snapshot JSON.
- **Test suite**: 145/145 tests passing.

## 2. Operator CLI

```bash
node evolution/engine/cli.ts doctor
node evolution/engine/cli.ts start            # daemon + dashboard background
node evolution/engine/cli.ts status
node evolution/engine/cli.ts export           # read-only JSON
node evolution/engine/cli.ts approvals
node evolution/engine/cli.ts approve <id>
node evolution/engine/cli.ts reject <id>
node evolution/engine/cli.ts dashboard --port 3110
node evolution/engine/cli.ts stop
node evolution/engine/cli.ts daemon --once
```

Runtime PID/log ada di `.mcness-run/` (gitignored); state durable di `~/.mcness/engine.sqlite`, ledger di `~/.mcness/signals.jsonl`, control spool di `~/.mcness/control/`.

## 3. Verifikasi Cepat

```bash
npm test
node evolution/builder/run-bench.ts
node .pi/skills/verify-mcness/scripts/doctor.mjs
node .pi/skills/verify-mcness/scripts/prove.mjs
node --test evolution/bench/test/formal.test.ts
```

## 4. Lanjutan

- Tambah task L2 di `evolution/bench/suite/` sesuai error lapangan.
- Pantau dashboard dan heartbeat daemon.
- Jalankan `maintain-formal-verification` / `maintain-verification` bila model atau fitur berubah.
- Proposal arsitektur: `docs/proposals/0002-durable-harness-agnostic-engine.md`.
