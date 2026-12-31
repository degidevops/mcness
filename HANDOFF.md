# HANDOFF.md — mcness (Global Autonomous Evolution Engine)

Status serah terima arsitektur dan dokumentasi untuk pengembangan **mcness v2 (Global Autonomous Self-Evolution)**.

---

## 1. Status Sesi Saat Ini

- **Sesi Grill**: Selesai 100% dan seluruh keputusan desain telah disepakati.
- **Dokumen Keputusan & Spesifikasi**:
  - `docs/decisions/0001-global-autonomous-llm-engine.md` (ADR lengkap hasil interview)
  - `docs/GLOSSARY.md` (Kamus istilah standar konsep L1/L2/L3, actor, dan lifecycle)
  - `docs/proposals/0001-autonomous-global-evolution.md` (Proposal teknis v2)
  - `SPEC.md` (Spesifikasi arsitektural v2 — model routing, smoke test sandbox, multi-artifact)
  - `PLAN.md` (Roadmap implementasi 4 tahap G1 s/d G4)
- **Dashboard Monitoring (2026-12-27)**:
  - `evolution/builder/dashboard.ts` berjalan di `http://127.0.0.1:3110`.
  - Menampilkan: (1) Antrean Masalah Backlog, (2) Status In-Flight Daemon, (3) Riwayat Patch Selesai & Notifikasi Global, (4) Status Caps & Live Logs.
  - Auto-refresh 5 detik, zero external dependency.
- **Kondisi Test Suite Saat Ini**: **101 / 101 tests passing cleanly**.
- **Runner CLI Lintas Platform (2026-12-30)**:
  - `scripts/mcness.mjs` (zero-dependency Node, Linux/macOS/Termux/Windows) menyediakan `start`/`stop`/`restart`/`status`/`logs` untuk watcher & dashboard background, plus `doctor`/`test`/`prove`/`bench`/`reflect`/`cycle`.
  - Default watcher background memakai `--dry-run`; mode apply wajib eksplisit `--apply`. PID metadata dan log tersimpan di `.mcness-run/` (gitignored), lock dibersihkan saat stop.
- **Out-of-Band Reflector (2026-12-29)**:
  - `.pi/extensions/signal-recorder/` dan symlink `~/.pi/agent/extensions/mcness-recorder` telah dihapus total.
  - Core schema & classifier pindah ke `evolution/ledger/core.ts`; reflector `evolution/builder/reflect.ts` memindai transkrip sesi pi JSONL secara out-of-band (byte-safe cursor, pending turns, dukungan `--no-extensions`).
  - Watcher sekarang memakai trigger `pendingTurns` dari refleksi transkrip (idle 15m / turns 20 / fallback 6h, min-gap dari `caps.yaml` saat ini 2m) plus trigger backlog deferred, bukan tail checkpoint ledger.
  - Swarm worker sessions under `<root>/.pi/swarm/teams/**/sessions/**` ikut dipindai; metadata `swarm` `{agent, team, taskId, worktree}` diinferensi dari layout path + session `cwd` dan ditulis ke ledger.
  - Unit tests: `evolution/ledger/test/core.test.ts` (10), `evolution/builder/test/reflect.test.ts` (9), `evolution/builder/test/watch.test.ts` (8).
- **Swarm + dstack Integration (2026-12-30, completed)**:
  - Pilar 1 (Input): `readSwarmContext()` membaca env pi-swarm-suite nyata (`PI_SWARM_MATE`, `PI_SWARM_TEAM_DIR`, `PI_SWARM_TASK_ID`) dan inferensi sesi worker (`inferSwarmContextFromSession`) dengan propagasi `swarm` ke entry ledger.
  - Pilar 2 (Strategy): `run-cycle.ts` default produksi memakai `createDefaultSwarmSynthesizer()` (Researcher -> Planner -> Reviewer via `pi -p --model ... --no-extensions --no-session`, plus explicit `--extension` dari field `extensions` `models.json` untuk provider seperti mcrouter) dengan fallback `HeadlessPiSynthesizer`.
  - Pilar 3 (Enforce): Gate selalu worktree-isolated (`worktree-gate.ts`), opsi dead `useIsolatedWorktree` dihapus.
  - Pilar 4 (Deploy): Validasi agent spec ketat (frontmatter `name`/`description`, opsional `tier`, body prompt non-empty, wajib `.md`), deploy ke `~/.pi/agent/agents/`, mirror dstack termasuk deletion, dan `sync.sh` menerima `PI_AGENT_DIR`.
  - Tests: total 101/101 pass (termasuk production swarm runner, swarm session reflection, dstack delete/mirror + `PI_AGENT_DIR`, runner CLI lintas platform, proposal quality gate, retry backoff/timeout/heartbeat, explicit provider extension loading, dan PR publish automation).
- **Proposal Quality Gate (2026-12-30)**:
  - `evolution/builder/strategy/quality.ts` menolak skill tipis (<160 karakter/<25 kata), generic boilerplate, dan proposal tanpa detail konkret; memvalidasi grounding terhadap evidence cluster.
  - Diwire ke heuristic `propose.ts`, `HeadlessPiSynthesizer`, Swarm pipeline, `run-cycle.ts`, dan enforce (`validateSkillContent`/`validateProposalArtifacts`); cluster tanpa evidence konkret ditolak, bukan difabrikasi.
- **Backlog Resilience & Progress Observability (2026-12-30)**:
  - `evolution/builder/cluster-attempts.ts` menyimpan outcome/backoff per signature (hash evidence, retry exponential 6h→24h) sehingga cluster tanpa evidence, ditolak, timeout, atau gagal tidak diulang setiap cycle; evidence berubah membuka retry.
  - `evolution/builder/run-cycle.ts` memfilter cluster tanpa evidence dan retry-backoff sebelum synthesis, memprioritaskan cluster evidence+occurrence, menjalankan synthesis async dengan `AbortSignal` + timeout per cluster (default 9m, dibatasi sisa wall cap), heartbeat live tiap 30s, serta `skipped_count` terpisah dari `deferred_count`. Watcher men-stream log cycle via `onLog` dan mencatat early returns.
  - Tests: total 98/98 pass, termasuk prefilter/prioritas, retry backoff + evidence change, timeout/abort/heartbeat, dan async headless/swarm runners.
- **PR Publish Automation (2026-12-31, owner-approved)** :
  - `evolution/builder/enforce/publish.ts`: 1 patch lolos gate = 1 branch/commit/PR `mcness` (`evolve/<patch-id>`) + PR `dstack` terpisah (mirror artifact + pointer submodule `apps/mcness`); merge `--rebase --delete-branch`, sinkron `main` lokal, lalu deploy ke `~/.pi/agent` hanya setelah kedua PR merged.
  - Fail-closed: retry sekali untuk error jaringan/push; kegagalan apa pun menghentikan watcher, membiarkan PR terbuka, dan tidak men-deploy runtime. `run-cycle.ts` melaporkan `fatal` dan `watch.ts` berhenti.
  - Rollback `executeRollback` menemukan commit patch lewat metadata (`apply patch <id>`) bila SHA berubah akibat rebase-merge.
  - Tests: `publish.test.ts` (happy path + fail-closed dstack) dan `apply.test.ts` (rollback setelah SHA rewrite); total 101/101 pass.
- **Caps Relaxation (2026-12-30, owner-authorized)**:
  - `evolution/constitution/caps.yaml` (L1, owner-authorized): `max_wall_time_minutes` 30→120, `max_candidate_patches` 100→500, `min_gap_minutes` 10→2.
  - `watch.ts` sekarang mengambil `min_gap_minutes` dari `caps.yaml` (fallback default `watch-core.ts` tetap 10m; CLI `--min-gap` tetap override).
- **Formal Verification (2026-12-27)**:
  - Spesifikasi kanonikal TLA+ (`McnessLifecycle.tla`) membuktikan 4 invarian konstitusi tanpa deadlock via TLC.
- **Caps Relaxation (2026-12-27)**:
  - `caps.yaml` & `admit.ts`: `min_gap_minutes` diturunkan ke 10 menit (dari 45m).
  - `max_candidate_patches` dinaikkan ke 100/cycle (dari 1).
  - `daily.max_cycles` dinaikkan ke 1000/hari (dari 6).
  - `weekly.max_applied_patches` dinaikkan ke 1000/pekan (dari 20).
  - Laju evolusi kini leluasa dan responsif tanpa hambatan buatan.
- **Stage G4 Delivered**:
  - `evolution/builder/enforce/deploy.ts`: Global atomic sync of approved multi-artifacts to `~/.pi/agent/skills/` and `~/.pi/agent/extensions/`, plus non-blocking event broadcast in `~/.mcness/notifications.jsonl`.
  - `evolution/builder/enforce/prune.ts`: Decommissions dead or regression-attributed artifacts based on utility registry.
  - All roadmap stages G1, G2, G3, G4 & Swarm Integration 100% complete and passing.

---

## 2. Peta Kerja & Panduan Lanjutan

Sistem v2 dan integrasi swarm telah selesai sepenuhnya (delivered). Pengembangan lanjutan dapat mencakup:
- Menambah task spesifik pada L2 benchmark (`evolution/bench/suite/`) sesuai pola error baru di lapangan.
- Monitoring berkala via dashboard lokal (`http://127.0.0.1:3110`).
- Upkeep berkala formal verification (`maintain-formal-verification`) dan feature map (`maintain-verification`).

---

## 3. Perintah Verifikasi Cepat

```bash
# Jalankan seluruh test suite yang ada (101 tests)
node --test evolution/ledger/test/ evolution/bench/test/ evolution/builder/test/

# Jalankan benchmark deterministik
node evolution/builder/run-bench.ts

# Runner CLI ringkas (background watcher/dashboard)
node scripts/mcness.mjs doctor
node scripts/mcness.mjs start all --dry-run
node scripts/mcness.mjs status
node scripts/mcness.mjs stop all
```
