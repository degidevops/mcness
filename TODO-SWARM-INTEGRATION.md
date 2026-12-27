# TODO: Integrasi mcness dengan pi-swarm-suite

Dokumen ini mencatat rencana integrasi penuh antara **mcness** (self-evolving harness) dan **pi-swarm-suite** (multi-agent orchestration runtime).

---

## 4 Pilar Arsitektur Integrasi

### 1. Pilar 1 — Swarm-Aware Signal Ingestion (Input Layer)
- **Tujuan**: Memperkaya pencatatan sinyal pada ledger dengan konteks multi-agent.
- **Item Pekerjaan**:
  - [x] Di `.pi/extensions/signal-recorder/core.ts`, baca variabel lingkungan atau metadata sesi swarm (`PI_SWARM_AGENT`, `PI_SWARM_TEAM`, `PI_SWARM_TASK_ID`, worktree path).
  - [x] Tambahkan field opsional `swarm?: { agent?: string, team?: string, taskId?: string, worktree?: string }` pada schema `SignalEntry`.
  - [x] Perbarui `evolution/ledger/SCHEMA.md` dan test suite `recorder.test.ts`.

### 2. Pilar 2 — SwarmProposalSynthesizer (Strategy Layer)
- **Tujuan**: Menggantikan atau mendampingi single-shot `HeadlessPiSynthesizer` dengan orkestrasi multi-agent.
- **Item Pekerjaan**:
  - [x] Buat file adapter `evolution/builder/strategy/propose-swarm.ts` mengimplementasikan `ProposalSynthesizer`.
  - [x] Rancang pipeline 3-agent via `swarm_delegate` (chain) atau inline roles:
    1. **Researcher**: Menginvestigasi klaster sinyal error dan context files terkait di repo.
    2. **Planner**: Merumuskan payload perubahan L3 (rules, prompts, skills, extensions).
    3. **Reviewer**: Memverifikasi kepatuhan L1/L2, budget baris AGENTS.md, dan Trace Reason sebelum masuk gate.
  - [x] Fallback otomatis ke `HeadlessPiSynthesizer` jika runtime swarm tidak terpasang atau sedang offline.
  - [x] Tambahkan unit test di `evolution/builder/test/propose-swarm.test.ts`.

### 3. Pilar 3 — Worktree-Isolated Evaluation Gate (Enforcement Layer)
- **Tujuan**: Mencegah workspace operator menjadi dirty saat pengujian patch kandidat.
- **Item Pekerjaan**:
  - [x] Di `evolution/builder/enforce/worktree-gate.ts`, manfaatkan git worktree terisolasi (mengikuti pola `pi-swarm-suite`) alih-alih scratch branch di working directory utama.
  - [x] Jalankan suite/replay/holdout benchmark di dalam worktree tersebut.
  - [x] Hapus worktree secara bersih setelah evaluasi selesai (*zero residue*).

### 4. Pilar 4 — Self-Healing & Dogfooding Lingkungan Swarm
- **Tujuan**: Memantau dan mengevolusi konfigurasi / prompt / skill swarm jika terdeteksi regresi berulang.
- **Item Pekerjaan**:
  - [x] Daftarkan artefak `.pi/agents/` dan `.pi/skills/` swarm sebagai target mutasi L3 yang valid.
  - [x] Pastikan validator artefak (`validate-artifact.ts`) dan deployer (`deploy.ts`) mengenali spesifikasi agent swarm.

---

## Catatan Migrasi Direktori
- Jika memindahkan project ke `../dstack/apps/mcness`, perbarui symlink global:
  ```bash
  ln -sfn <path-baru>/apps/mcness/.pi/extensions/signal-recorder ~/.pi/agent/extensions/mcness-recorder
  ```
