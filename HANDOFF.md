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
- **Kondisi Test Suite v1 & v2 Saat Ini**: **52 / 52 tests passing cleanly**.
- **Caps Relaxation (2026-12-27)**:
  - `caps.yaml` & `admit.ts`: `min_gap_minutes` diturunkan ke 10 menit (dari 45m).
  - `max_candidate_patches` dinaikkan ke 100/cycle (dari 1).
  - `daily.max_cycles` dinaikkan ke 1000/hari (dari 6).
  - `weekly.max_applied_patches` dinaikkan ke 1000/pekan (dari 20).
  - Laju evolusi kini leluasa dan responsif tanpa hambatan buatan.
- **Stage G4 Delivered**:
  - `evolution/builder/enforce/deploy.ts`: Global atomic sync of approved multi-artifacts to `~/.pi/agent/skills/` and `~/.pi/agent/extensions/`, plus non-blocking event broadcast in `~/.mcness/notifications.jsonl`.
  - `evolution/builder/enforce/prune.ts`: Decommissions dead or regression-attributed artifacts based on utility registry.
  - Updated `evolution/constitution/caps.yaml` with v2 limits (min-gap 45m, max 1 patch/cycle, max 6 cycles/day).
  - All roadmap stages G1, G2, G3, G4 100% complete and passing.

---

## 2. Peta Kerja Tahap Berikutnya (Roadmap G1–G4)

Jika sesi ini terputus atau model berganti, agent berikutnya harus melanjutkan secara berurutan sesuai `PLAN.md`:

1. **Tahap G1: Global Ledger & Path Abstraction**
   - Mengarahkan `signal-recorder` ke ledger terpusat `~/.mcness/signals.jsonl`.
   - Menginstall/menautkan extension recorder ke `~/.pi/agent/extensions/` agar merekam dari semua direktori coding.
   - Menyesuaikan `watch-core.ts` & `watch.ts` untuk membaca ledger global secara default.

2. **Tahap G2: Model Routing & LLM Synthesizer**
   - Membuat `evolution/constitution/models.json` (primary + fallbacks).
   - Membangun `strategy/propose-llm.ts` yang memanggil `pi -p` headless dengan auto-fallback jika model primer down/timeout.
   - Menyiapkan antarmuka `ProposalSynthesizer` untuk integrasi masa depan ke `pi-swarm-suite`.

3. **Tahap G3: Multi-Artifact Target & Sandboxed Smoke Test**
   - Menambahkan generator dan validator untuk `skills/` dan `extensions/`.
   - Membangun `enforce/smoke.ts` (menjalankan `pi -p --extension` di folder temp untuk membuktikan tidak ada runtime crash).

4. **Tahap G4: Global Deployer & Pruning Lifecycle**
   - Membangun `enforce/deploy.ts` (sync artefak yang lolos gate ke `~/.pi/agent/skills/` dan `~/.pi/agent/extensions/`).
   - Membangun `enforce/prune.ts` (siklus pembersihan artefak mati/tidak berguna).
   - Memperbarui `caps.yaml` (min-gap 45m, max 1 patch/cycle, max 6 cycles/day).

---

## 3. Perintah Verifikasi Cepat

```bash
# Jalankan seluruh test suite yang ada
node --test .pi/extensions/signal-recorder/test/ evolution/bench/test/ evolution/builder/test/

# Jalankan benchmark deterministik
node evolution/builder/run-bench.ts
```
