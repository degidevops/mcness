# mcness — Self-Evolving Coding Agent Harness

**mcness** adalah harness self-evolving untuk coding agent berbasis `pi`. Sistem ini merekam jejak eksekusi dan error kerja, lalu secara *out-of-band* menyintesis, menguji, dan menerapkan perbaikan pada lingkungannya sendiri (rule, prompt, konfigurasi, extension) tanpa regresi dan di bawah konstitusi yang terkunci (L1).

> **Core Principle**: Evolusi lingkungan (bukan bobot model), maker ≠ reviewer, konstitusi tidak bisa mengamandemen dirinya sendiri secara otonom, dan instruksi tetap dapat dipahami model (`AGENTS.md` $\le 60$ baris).

---

## 3-Layer Mutation Model

Sesuai arXiv:2512.18552 dan spesifikasi di `SPEC.md`:
- **L1 (Constitution & Enforce)**: *Owner-only locked*. Aturan dasar, admission limits (`caps.yaml`), evaluasi gerbang, dan rollback. Model dan builder tidak memiliki hak tulis di sini.
- **L2 (Benchmark Suite)**: *Add-only*. Dataset benchmark (`suite/`, `replay/`, `holdout/`) dan anchor kebenaran. Task atau anchor tidak boleh dihapus atau dilemahkan.
- **L3 (Free Mutation / Target Evolusi)**: Rule model (`AGENTS.md`), helper scripts, konfigurasi, dan pi extensions. Dimutasi oleh builder out-of-band melalui evaluasi gerbang ketat (*zero regression*).

---

## Arsitektur & Komponen

1. **Out-of-Band Session Reflector & Ledger (`evolution/ledger/core.ts`, `evolution/builder/reflect-core.ts`, `evolution/builder/reflect.ts`)**:
   - Berjalan di luar sesi kerja pi; membaca transkrip sesi JSONL under `~/.pi/agent/sessions/` dan sesi worker pi-swarm-suite under `.pi/swarm/teams/**/sessions/**` (tetap bekerja meski sesi memakai `--no-extensions`).
   - Menangkap `tool_error`, `failed_check`, `rework`, capability denial, verifikasi dangkal, dan koreksi user eksplisit/implisit.
   - Menyimpan ke append-only ledger `~/.mcness/signals.jsonl` (pure core schema di `evolution/ledger/core.ts`), dengan metadata `swarm` (`agent`, `team`, `taskId`, `worktree`) untuk sesi worker.
   - Tidak ada extension atau symlink di sesi kerja; tidak ada overhead in-band.

2. **Out-of-Band Watcher Daemon (`evolution/builder/watch.ts` & `watch-core.ts`)**:
   - Berjalan di background di luar sesi coding interaktif.
   - Menjalankan reflector untuk memindai transkrip sesi dan melacak `pendingTurns` per sesi.
   - Terpicu oleh idle (15m), total turns (20), atau fallback interval (6h) sejak siklus terakhir.
   - Memiliki anti-storm rate limit (min-gap dari `caps.yaml`, saat ini 2m; `--min-gap` override) dan locking eksklusif (`watch.lock`, `cycle.lock`).
   - Dijalankan sebagai daemon atau one-shot `--if-due`; tidak di-auto-spawn dari sesi pi.

3. **Deterministic Benchmark Runner (`evolution/builder/run-bench.ts`)**:
   - Menjalankan suite pengujian deterministik (`suite/`, `replay/`, `holdout/`).
   - Menghitung pass rate, skor absolut, dan baseline noise band.

4. **Evolution Pipeline (`evolution/builder/run-cycle.ts`)**:
   - **Clustering (`cluster.ts`)**: Mengelompokkan sinyal error berulang ($\ge 2$ kali).
   - **Backlog Resilience (`cluster-attempts.ts`, `run-cycle.ts`)**: Cluster tanpa evidence konkret di-skip sebelum LLM; cluster yang gagal/ditolak masuk retry backoff eksponensial (6h→24h) dan di-retry hanya jika evidence berubah; cluster actionable diprioritaskan berdasarkan evidence + occurrence. Synthesis async per-cluster memakai timeout, AbortSignal, heartbeat live, dan log progress langsung; `skipped_count` dilaporkan terpisah dari `deferred_count`.
   - **Strategy Proposal (`strategy/propose-swarm.ts`, `strategy/propose-llm.ts`)**: Default produksi `SwarmProposalSynthesizer` 3-agent (Researcher → Planner → Reviewer) dengan fallback `HeadlessPiSynthesizer`; `run-cycle.ts` memilihnya kecuali synthesizer di-inject atau dry-run. Headless workers memakai `--no-extensions --no-session` dan memuat provider extension yang dikonfigurasi `models.json` (`extensions`, mis. `~/.pi/agent/extensions/mcrouter/index.ts`) secara eksplisit lewat `--extension`.
   - **Quality Gate (`strategy/quality.ts`)**: Menolak proposal skill yang tipis/generic boilerplate/tanpa detail konkret, memvalidasi grounding terhadap evidence cluster, dan memblokir fallback fabrikasi saat evidence kosong.
   - **Admission Control (`enforce/admit.ts`)**: Memfilter pelanggaran L1/L2 dan batas kuota `caps.yaml`.
   - **Evaluation Gate (`enforce/gate.ts`)**: Menolak kandidat jika menyebabkan penurunan skor atau regresi pada task manapun.
   - **PR Publish Automation & Rollback (`enforce/publish.ts`, `enforce/apply.ts`, `enforce/rollback.ts`)**: Setiap kandidat lolos gate dipublikasikan sebagai satu branch/commit/PR di `mcness` (`evolve/<patch-id>`, commit apply + metadata terstruktur), di-merge `--rebase --delete-branch`, lalu perubahan yang sama di-mirror ke repo `dstack` (artifact + pointer submodule `apps/mcness`) lewat PR kedua, baru setelah itu di-deploy ke runtime `~/.pi/agent`. Kegagalan publish bersifat fail-closed: retry sekali untuk error jaringan/push, watcher berhenti, runtime tidak di-deploy; rollback mencari commit patch lewat metadata bila SHA berubah akibat rebase-merge.
   - **dstack Bridge (`enforce/deploy.ts`)**: Mirror artefak deployed (`skills/`, `extensions/`, `agents/`) ke repo dstack termasuk deletion, lalu menjalankan `scripts/sync.sh --harness pi` dengan `PI_AGENT_DIR` mengarah ke root `~/.pi/agent` (atau override).

5. **Coherence Review & Report (`strategy/coherence.ts`, `report.ts`)**:
   - Menjaga kepatuhan `AGENTS.md` terhadap batas baris dan kejelasan alasan (*Reason trace*).
   - Menghitung metrik EV-M1 s/d EV-M6 dan melacak kemajuan Definition of Done (DoD A, C, B).

---

## Perintah Kerja

```bash
# Menjalankan seluruh test suite (101 unit & integration tests)
node --test evolution/ledger/test/ evolution/bench/test/ evolution/builder/test/

# Menjalankan benchmark runner deterministik
node evolution/builder/run-bench.ts

# Menjalankan satu siklus evolusi manual (dry-run mode)
node evolution/builder/run-cycle.ts

# Memeriksa status watcher out-of-band
node evolution/builder/watch.ts --if-due
```

### Runner CLI lintas platform (`scripts/mcness.mjs`)
Zero-dependency Node runner untuk Linux, macOS, Termux, dan Windows:

```bash
node scripts/mcness.mjs doctor
node scripts/mcness.mjs test
node scripts/mcness.mjs prove
node scripts/mcness.mjs start            # watcher background (default aman: --dry-run)
node scripts/mcness.mjs start dashboard  # dashboard background di 127.0.0.1:3110
node scripts/mcness.mjs start all        # watcher + dashboard
node scripts/mcness.mjs start watcher --apply  # siklus nyata (tanpa --dry-run)
node scripts/mcness.mjs status           # cek PID/lock/log service
node scripts/mcness.mjs logs watcher --follow
node scripts/mcness.mjs stop all
node scripts/mcness.mjs restart watcher
node scripts/mcness.mjs watch --if-due --dry-run   # foreground one-shot
node scripts/mcness.mjs dashboard --port 3110     # foreground dashboard
```

Default `start` memakai mode aman `--dry-run`; mode apply harus eksplisit dengan `--apply`. State runtime (PID metadata + log) disimpan di `.mcness-run/` (gitignored). Override root via env `MCNESS_ROOT`, port dashboard via `--port` atau env `MCNESS_PORT`.

---

## Pointers Dokumen
- **Spesifikasi Lengkap**: `SPEC.md`
- **Rencana & Kriteria DoD**: `PLAN.md`
- **Kontrak Konstitusi**: `specs/self-evolving-harness.md`
- **Ledger Schema**: `evolution/ledger/SCHEMA.md`
- **Status & Handoff**: `HANDOFF.md`
