/**
 * Minimal zero-dependency local web dashboard for mcness.
 * Shows:
 *  1. Backlog / Antrean Masalah (Clusters qualifying for patches)
 *  2. In-Progress / Daemon Status (Watcher PID, cycle.lock, live watcher log)
 *  3. Selesai / Deployed & Applied (last-known-good.json, ~/.mcness/notifications.jsonl)
 *  4. Constitutional Caps & Metrics (caps.yaml, evolution-report.md)
 */

import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { readLedger, clusterSignals } from "./cluster.ts";
import { getLedgerPath, getMcnessHomeDir } from "./ledger-path.ts";
import { loadCaps } from "./enforce/admit.ts";

import { readStateSnapshot, type StateSnapshot } from "./statechart.ts";

export interface DashboardData {
  status: {
    watcher_running: boolean;
    watcher_mode: string | null;
    cycle_running: boolean;
    last_cycle_ts: string | null;
    deferred_count: number;
    statechart: StateSnapshot;
  };
  backlog: Array<{
    signature: string;
    type: string;
    count: number;
    first_seen: string;
    last_seen: string;
    sample: Record<string, unknown>;
  }>;
  completed: {
    applied_patches: unknown[];
    notifications: unknown[];
  };
  caps: unknown;
  recent_logs: string[];
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isLockAlive(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  try {
    return isPidAlive(parseInt(readFileSync(lockPath, "utf-8").trim(), 10));
  } catch {
    return false;
  }
}

export function collectDashboardData(root: string = process.cwd()): DashboardData {
  const watchLockPath = join(root, "evolution/builder/watch.lock");
  const cycleLockPath = join(root, "evolution/builder/cycle.lock");
  const statePath = join(root, "evolution/builder/watch-state.json");
  const logPath = join(root, "evolution/reports/watcher.log");
  const lkgPath = join(root, "evolution/reports/last-known-good.json");
  const notifPath = join(getMcnessHomeDir(root), "notifications.jsonl");

  let lastCycleTs: string | null = null;
  let deferredCount = 0;
  if (existsSync(statePath)) {
    try {
      const s = JSON.parse(readFileSync(statePath, "utf-8"));
      lastCycleTs = s.lastCycleTs ?? null;
      if (typeof s.deferredCount === "number" && Number.isFinite(s.deferredCount)) {
        deferredCount = Math.max(0, Math.trunc(s.deferredCount));
      }
    } catch {
      /* ignore */
    }
  }

  let watcherMode: string | null = null;
  const runnerMetaPath = join(root, ".mcness-run", "watcher.pid");
  if (existsSync(runnerMetaPath)) {
    try {
      const meta = JSON.parse(readFileSync(runnerMetaPath, "utf-8"));
      if (typeof meta.mode === "string") watcherMode = meta.mode;
    } catch {
      /* ignore */
    }
  }

  // 1. Backlog / Clusters
  const entries = readLedger(getLedgerPath(root));
  const clusters = clusterSignals(entries, 2).filter((c) => c.qualifies_for_patch);
  const backlog = clusters.map((c) => ({
    signature: c.signature,
    type: c.type,
    count: c.count,
    first_seen: c.first_seen,
    last_seen: c.last_seen,
    sample: c.sample_details[0] || {},
  }));

  // 2. Completed / Applied
  let appliedPatches: unknown[] = [];
  if (existsSync(lkgPath)) {
    try {
      appliedPatches = JSON.parse(readFileSync(lkgPath, "utf-8"));
    } catch {
      appliedPatches = [];
    }
  }

  let notifications: unknown[] = [];
  if (existsSync(notifPath)) {
    try {
      notifications = readFileSync(notifPath, "utf-8")
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l));
    } catch {
      notifications = [];
    }
  }

  // 3. Logs
  let recentLogs: string[] = [];
  if (existsSync(logPath)) {
    try {
      recentLogs = readFileSync(logPath, "utf-8")
        .split("\n")
        .filter(Boolean)
        .slice(-30);
    } catch {
      recentLogs = [];
    }
  }

  let statechart = readStateSnapshot(root);
  if (statechart.macro_state !== "IDLE" && !isPidAlive(Number(statechart.pid))) {
    const stalePid = statechart.pid;
    const staleState = `${statechart.macro_state}/${statechart.micro_state}`;
    statechart = {
      ...statechart,
      macro_state: "IDLE",
      micro_state: "NONE",
      current_candidate_id: undefined,
      pid: 0,
      details: `Stale snapshot ignored: cycle PID ${stalePid} is not running (previous state ${staleState}).`,
    };
  }

  return {
    status: {
      watcher_running: isLockAlive(watchLockPath),
      watcher_mode: watcherMode,
      cycle_running: isLockAlive(cycleLockPath),
      last_cycle_ts: lastCycleTs,
      deferred_count: deferredCount,
      statechart,
    },
    backlog,
    completed: {
      applied_patches: appliedPatches,
      notifications,
    },
    caps: loadCaps(root).caps,
    recent_logs: recentLogs,
  };
}

export function renderDashboardHtml(data: DashboardData): string {
  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>mcness — Self-Evolving Harness Dashboard</title>
  <style>
    :root {
      --bg: #0d1117;
      --card: #161b22;
      --border: #30363d;
      --text: #c9d1d9;
      --heading: #58a6ff;
      --accent: #238636;
      --warn: #d29922;
      --danger: #f85149;
      --purple: #bc8cff;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      margin: 0;
      padding: 20px;
      line-height: 1.5;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid var(--border);
      padding-bottom: 16px;
      margin-bottom: 24px;
    }
    h1 { margin: 0; font-size: 1.6rem; color: var(--heading); }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 12px;
      font-size: 0.8rem;
      font-weight: 600;
    }
    .badge-ok { background: #1f3b25; color: #3fb950; border: 1px solid #238636; }
    .badge-warn { background: #3c2f16; color: #e3b341; border: 1px solid #9e6a03; }
    .badge-err { background: #3b1c1d; color: #f85149; border: 1px solid #da3633; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 20px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
    }
    .card h2 {
      margin-top: 0;
      font-size: 1.15rem;
      border-bottom: 1px solid var(--border);
      padding-bottom: 8px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.85rem;
      margin-top: 8px;
    }
    th, td {
      padding: 8px;
      text-align: left;
      border-bottom: 1px solid var(--border);
    }
    th { color: #8b949e; }
    pre {
      background: #090c10;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      font-size: 0.8rem;
      overflow-x: auto;
      max-height: 250px;
    }
    .count { font-weight: bold; color: var(--heading); }
    .refresh-note { font-size: 0.8rem; color: #8b949e; text-align: right; }
  </style>
  <script>
    // Auto refresh every 5 seconds
    setInterval(() => location.reload(), 5000);
  </script>
</head>
<body>
  <header>
    <div>
      <h1>⚡ mcness Self-Evolution Dashboard</h1>
      <small style="color: #8b949e;">Autonomous L1/L2/L3 Self-Evolving Harness for Pi</small>
    </div>
    <div>
      ${
        data.status.cycle_running
          ? '<span class="badge badge-warn">⚙️ CYCLE ACTIVE (In-Flight)</span>'
          : data.status.watcher_running
          ? `<span class="badge badge-ok">🟢 WATCHER READY (${escapeHtml(data.status.watcher_mode ?? "unknown")}${data.status.deferred_count > 0 ? ` · ${data.status.deferred_count} deferred` : ""})</span>`
          : '<span class="badge badge-err">🔴 WATCHER STOPPED</span>'
      }
      <div class="refresh-note">Auto-refresh: 5s</div>
    </div>
  </header>

  <div class="grid">
    <!-- Live Statechart Engine Status -->
    <div class="card" style="grid-column: span 2;">
      <h2>
        <span>⚙️ Live Statechart Lifecycle</span>
        <span class="badge ${data.status.statechart.macro_state === "IDLE" ? "badge-ok" : "badge-warn"}">
          ${escapeHtml(data.status.statechart.macro_state)}${data.status.statechart.micro_state !== "NONE" ? ` : ${escapeHtml(data.status.statechart.micro_state)}` : ""}
        </span>
      </h2>
      <div style="display: flex; gap: 1.5rem; flex-wrap: wrap; margin-top: 0.5rem; font-size: 0.85rem;">
        <div><strong>Macro State:</strong> <code>${escapeHtml(data.status.statechart.macro_state)}</code></div>
        <div><strong>Micro State:</strong> <code>${escapeHtml(data.status.statechart.micro_state)}</code></div>
        ${data.status.statechart.current_candidate_id ? `<div><strong>Active Candidate:</strong> <code>${escapeHtml(String(data.status.statechart.current_candidate_id))}</code></div>` : ""}
        <div><strong>PID:</strong> <code>${escapeHtml(String(data.status.statechart.pid))}</code></div>
        <div><strong>Last Update:</strong> ${escapeHtml(new Date(data.status.statechart.updated_at).toLocaleTimeString("id-ID"))}</div>
      </div>
      ${data.status.statechart.details ? `<div style="margin-top: 0.5rem; color: var(--warn); font-size: 0.85rem;"><em>Note: ${escapeHtml(data.status.statechart.details)}</em></div>` : ""}
    </div>

    <!-- 1. Antrean / Backlog Masalah -->
    <div class="card" style="grid-column: span 2;">
      <h2>
        <span>📋 Antrean Masalah (Backlog)</span>
        <span class="count">${data.backlog.length} klaster${data.status.deferred_count > 0 ? ` · ${data.status.deferred_count} deferred` : ""}</span>
      </h2>
      ${
        data.backlog.length === 0
          ? "<p style='color: #8b949e;'>Tidak ada masalah tertunda yang memenuhi syarat (&ge;2 kemunculan).</p>"
          : `<table>
          <thead>
            <tr>
              <th>Tipe</th>
              <th>Signature</th>
              <th>Frekuensi</th>
              <th>Terakhir Muncul</th>
              <th>Contoh Masalah</th>
            </tr>
          </thead>
          <tbody>
            ${data.backlog
              .map(
                (b) => `<tr>
                <td><span class="badge ${
                  b.type === "tool_error"
                    ? "badge-err"
                    : b.type === "failed_check"
                    ? "badge-warn"
                    : "badge-ok"
                }">${escapeHtml(b.type)}</span></td>
                <td><code>${escapeHtml(b.signature)}</code></td>
                <td><strong>${escapeHtml(String(b.count))}x</strong></td>
                <td>${escapeHtml(new Date(b.last_seen).toLocaleTimeString("id-ID"))}</td>
                <td><code style="font-size: 0.75rem;">${escapeHtml(
                  JSON.stringify(b.sample)
                )}</code></td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>`
      }
    </div>

    <!-- 2. Selesai / Applied Patches -->
    <div class="card">
      <h2>
        <span>✅ Perbaikan Selesai (Applied Patches)</span>
        <span class="count">${data.completed.applied_patches.length}</span>
      </h2>
      ${
        data.completed.applied_patches.length === 0
          ? "<p style='color: #8b949e;'>Belum ada patch yang terpasang.</p>"
          : `<table>
          <thead>
            <tr>
              <th>Patch ID</th>
              <th>Trigger</th>
              <th>Commit</th>
              <th>Skor</th>
            </tr>
          </thead>
          <tbody>
            ${(data.completed.applied_patches as any[])
              .map(
                (p) => `<tr>
                <td><code>${escapeHtml(String(p.patch_id ?? ""))}</code></td>
                <td><code>${escapeHtml(String(p.trigger_signature ?? ""))}</code></td>
                <td><code>${escapeHtml(String(p.git_commit ?? "").slice(0, 7))}</code></td>
                <td>${escapeHtml(String(p.before_score ?? ""))} &rarr; ${escapeHtml(String(p.after_score ?? ""))}</td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>`
      }
    </div>

    <!-- 3. Global Notifications / Broadcast -->
    <div class="card">
      <h2>
        <span>📢 Artefak Global Terpasang</span>
        <span class="count">${data.completed.notifications.length}</span>
      </h2>
      ${
        data.completed.notifications.length === 0
          ? "<p style='color: #8b949e;'>Belum ada artefak global baru yang disiarkan.</p>"
          : `<pre>${escapeHtml(
              JSON.stringify(data.completed.notifications, null, 2)
            )}</pre>`
      }
    </div>

    <!-- 4. Konfigurasi Caps & Anti-Storm -->
    <div class="card">
      <h2>⚙️ Konfigurasi Caps (Konstitusi)</h2>
      <pre>${escapeHtml(JSON.stringify(data.caps, null, 2))}</pre>
    </div>

    <!-- 5. Watcher Log Terbaru -->
    <div class="card" style="grid-column: span 2;">
      <h2>📜 Log Aktivitas Daemon (Terbaru)</h2>
      <pre>${
        data.recent_logs.length === 0
          ? "Belum ada log dari watcher."
          : escapeHtml(data.recent_logs.join("\n"))
      }</pre>
    </div>
  </div>
</body>
</html>`;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export function startDashboard(port: number = 3110, root: string = process.cwd()) {
  const server = createServer((req, res) => {
    if (req.url === "/api/data") {
      const data = collectDashboardData(root);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
      return;
    }

    const data = collectDashboardData(root);
    const html = renderDashboardHtml(data);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`[mcness-dashboard] Running at http://127.0.0.1:${port}`);
  });

  return server;
}

if (process.argv[1]?.endsWith("dashboard.ts") || process.argv[1]?.endsWith("dashboard.js")) {
  const port = Number(process.env.MCNESS_PORT || 3110);
  startDashboard(port);
}
