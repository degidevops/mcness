# mcness — Durable Self-Evolving Coding Agent Harness

**mcness** adalah harness self-evolving untuk coding agent dengan inti portabel yang harness-agnostic. Sistem ini merekam jejak eksekusi dan error kerja, lalu secara *out-of-band* menyintesis, menguji, dan menerapkan perbaikan pada lingkungannya sendiri (rule, prompt, konfigurasi, skill, extension) tanpa regresi dan di bawah konstitusi yang terkunci (L1).

> **Core Principle**: Evolusi lingkungan (bukan bobot model), maker ≠ reviewer, konstitusi tidak bisa diamandemen secara otonom, dan instruksi tetap dapat dipahami model (`AGENTS.md` ≤ 60 baris).

---

## 3-Layer Mutation Model

- **L1 (Constitution & Enforce)**: *Owner-only locked*. Aturan dasar, admission limits (`caps.yaml`), evaluasi gerbang, dan rollback.
- **L2 (Benchmark Suite)**: *Add-only*. Dataset benchmark (`suite/`, `replay/`, `holdout/`) dan anchor kebenaran.
- **L3 (Free Mutation / Target Evolusi)**: Rule model (`AGENTS.md`), helper scripts, konfigurasi, dan pi extensions. Dimutasi oleh builder out-of-band melalui evaluasi gerbang ketat (*zero regression*).

---

## Arsitektur Durable Engine

1. **Out-of-Band Session Reflector & Ledger (`evolution/builder/reflect-core.ts`, `evolution/engine/tasks/reflect.ts`)**:
   - Memindai transkrip sesi JSONL lewat `SessionAdapter` (default Pi: `~/.pi/agent/sessions/` dan `.pi/swarm/teams/**/sessions/**`).
   - Menangkap `tool_error`, `failed_check`, `rework`, capability denial, verifikasi dangkal, dan koreksi user.
   - Menulis sinyal ke append-only ledger `~/.mcness/signals.jsonl`; cursor byte-offset dan `pendingTurns` disimpan di SQLite durable state.

2. **Durable Task Engine (`evolution/engine/`)**:
   - Menggunakan `@earendil-works/pi-durable` + SQLite sebagai satu-satunya writer. Tidak ada lock file (`watch.lock`, `cycle.lock`) dan tidak ada state JSON runtime.
   - **Trigger task** (`tasks/trigger.ts`) mem-poll tiap menit dan menjalankan rantai durable: `reflect → cluster → cycle`. Trigger memakai `evaluateTriggers` murni (`trigger-eval.ts`): idle 15m, turns 20, fallback 6h, backlog, dan anti-storm `min_gap_minutes` dari `caps.yaml`.
   - **Cycle task** (`tasks/cycle.ts`) menjalankan rantai: `propose → admit → bench → gate → apply → publish → deploy → prune`, dengan rollback/fail-closed saat publish gagal.
   - **Service tasks** (`service-ingest.ts`, `service-control.ts`) melakukan ingest ledger secara idempotent dan memproses control spool (`~/.mcness/control/*.json`).
   - Semua state (cursor ingest, cursor reflect, snapshot cluster, attempts, patch/publish state, konfigurasi operasional, heartbeat) disimpan di SQLite; restart melanjutkan fase terakhir tanpa membuka PR kedua.

3. **Deterministic Benchmark Runner (`evolution/builder/run-bench.ts`)**:
   - Menjalankan suite pengukuran deterministik (`suite/`, `replay/`, `holdout/`) dan menghitung pass rate, skor absolut, serta baseline noise band.

4. **Evolution Pipeline (`evolution/builder/` + `evolution/engine/tasks/`)**:
   - **Clustering (`cluster.ts`)**: Mengelompokkan sinyal error berulang (≥ 2 kali).
   - **Backlog Resilience (`cluster-attempts.ts`, `engine/attempts.ts`)**: Cluster tanpa evidence konkret di-skip sebelum LLM; cluster gagal/ditolak masuk retry backoff eksponensial (6h→24h) dan di-retry hanya jika evidence berubah; cluster actionable diprioritaskan.
   - **Strategy Proposal (`strategy/propose-swarm.ts`, `strategy/propose-llm.ts`, `engine/tasks/propose.ts`)**: Tiga panggilan `pi-ai` langsung (Researcher → Planner → Reviewer) melalui `ModelGateway` portabel (`evolution/core/model/`) dengan routing, fallback, key pool, timeout, dan cooldown; kualitas proposal divalidasi `strategy/quality.ts` terhadap evidence cluster.
   - **Admission Control (`enforce/admit.ts`, `engine/tasks/admit.ts`)**: Memfilter pelanggaran L1/L2 dan batas kuota `caps.yaml`.
   - **Evaluation Gate (`enforce/gate.ts`, `engine/tasks/gate.ts`)**: Menjalankan baseline bench lalu gate terisolasi; menolak regresi.
   - **Apply, Publish, Deploy, Prune, Rollback (`enforce/apply.ts`, `publish.ts`, `deploy.ts`, `prune.ts`, `rollback.ts`)**: Satu patch lolos gate menjadi satu PR `mcness` (`evolve/<patch-id>`) dan satu PR `dstack`; deploy hanya setelah keduanya merge. Rollback menemukan commit patch lewat metadata setelah rebase.
   - **Envelope & Approvals (`engine/envelope.ts`, `tasks/control.ts`)**: Perubahan `caps.yaml`/`routing.json` yang meningkatkan biaya atau rate menjadi pending approval; perubahan aman dan nilai operasional SQLite berjalan otonom. Approval tersedia lewat CLI dan dashboard.

5. **Operator CLI & Dashboard (`evolution/engine/cli.ts`, `dashboard.ts`)**:
   - CLI: `start`, `stop`, `status`, `export`, `approvals`, `approve`, `reject`, `dashboard`, `daemon [--once]`, `doctor`.
   - `start` menjalankan daemon (SQLite writer) + dashboard read-only di `127.0.0.1:3110`. `status`/`export`/`approvals` membuka SQLite read-only. Dashboard tidak pernah menulis SQLite; tombol approval menulis control spool.
   - State runtime (PID, log) di `.mcness-run/`; state durable di `~/.mcness/engine.sqlite` (override `MCNESS_HOME`, `MCNESS_DB_PATH`, `MCNESS_LEDGER_PATH`, `MCNESS_CONTROL_DIR`).

6. **Portable Core & Adapters (`evolution/core/`, `evolution/adapters/pi/`)**:
   - `evolution/core/model/` — katalog model, routing/credentials importer, router dengan fallback/key pool/cooldown, dan `ModelGateway` langsung ke `pi-ai`.
   - `evolution/core/swarm/` — role markdown, task graph, worktree isolation, scope check, dan review gate minimal.
   - `evolution/adapters/pi/` — satu-satunya tempat path sesi Pi, format artifact, dan CLI headless Pi; core tidak mengimpor `pi-durable`, `chord`, atau kode harness.

7. **Formal Verification (`evolution/constitution/formal/McnessLifecycle.tla`)**:
   - Model TLA+ untuk fase durable, owner approval, dan crash-resume; diperiksa TLC lewat `evolution/bench/test/formal.test.ts`.

---

## Perintah Kerja

```bash
# Seluruh test suite
npm test

# Benchmark runner deterministik
node evolution/builder/run-bench.ts

# Reflector one-shot
node evolution/builder/reflect.ts

# Operator CLI
node evolution/engine/cli.ts doctor
node evolution/engine/cli.ts start
node evolution/engine/cli.ts status
node evolution/engine/cli.ts export
node evolution/engine/cli.ts approvals
node evolution/engine/cli.ts approve <id>
node evolution/engine/cli.ts reject <id>
node evolution/engine/cli.ts dashboard --port 3110
node evolution/engine/cli.ts stop
```

`start` memakai mode aman (dry-run) secara default. Override port dashboard via `--port` atau env `MCNESS_PORT`.

---

## Pointers Dokumen
- **Spesifikasi Lengkap**: `SPEC.md`
- **Rencana & Kriteria DoD**: `PLAN.md`
- **Proposal v3**: `docs/proposals/0002-durable-harness-agnostic-engine.md`
- **Kontrak Konstitusi**: `specs/self-evolving-harness.md`
- **Ledger Schema**: `evolution/ledger/SCHEMA.md`
- **Formal Model**: `evolution/constitution/formal/McnessLifecycle.tla`
- **Porting Guide**: `docs/PORTING.md`
- **Upstream Pins**: `docs/UPSTREAM.md`
