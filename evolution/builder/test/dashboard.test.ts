import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDashboardData, renderDashboardHtml } from "../dashboard.ts";

test("dashboard: collects valid data structure", () => {
  const data = collectDashboardData();
  assert.ok(typeof data.status === "object");
  assert.ok(Array.isArray(data.backlog));
  assert.ok(Array.isArray(data.completed.applied_patches));
  assert.ok(typeof data.caps === "object");
  assert.ok(Array.isArray(data.recent_logs));
});

test("dashboard: renders html page with backlog and status", () => {
  const data = collectDashboardData();
  const html = renderDashboardHtml(data);
  assert.ok(html.includes("mcness Self-Evolution Dashboard"));
  assert.ok(html.includes("Antrean Masalah (Backlog)"));
  assert.ok(html.includes("Perbaikan Selesai"));
});

test("dashboard: marks dead-pid statechart snapshots stale and shows deferred backlog", () => {
  const root = mkdtempSync(join(tmpdir(), "dashboard-stale-"));
  mkdirSync(join(root, "evolution", "builder"), { recursive: true });
  mkdirSync(join(root, "evolution", "reports"), { recursive: true });
  writeFileSync(join(root, "evolution", "builder", "watch-state.json"), JSON.stringify({
    lastCycleTs: "2026-12-30T04:00:00.000Z",
    deferredCount: 42,
  }));
  writeFileSync(join(root, "evolution", "builder", "watch.lock"), String(process.pid));
  writeFileSync(join(root, "evolution", "reports", "cycle-state.json"), JSON.stringify({
    macro_state: "PROCESSING_QUEUE",
    micro_state: "SYNTHESIZING",
    current_candidate_id: "cand-dead",
    started_at: "2026-12-30T03:00:00.000Z",
    updated_at: "2026-12-30T03:30:00.000Z",
    pid: 999999999,
    details: "Synthesizing proposal for old-signature",
  }));

  const previousHome = process.env.MCNESS_HOME;
  const previousLocalLedger = process.env.MCNESS_LOCAL_LEDGER;
  process.env.MCNESS_HOME = root;
  process.env.MCNESS_LOCAL_LEDGER = "1";
  try {
    const data = collectDashboardData(root);
    assert.equal(data.status.watcher_running, true);
    assert.equal(data.status.watcher_mode, null);
    assert.equal(data.status.deferred_count, 42);
    assert.equal(data.status.statechart.macro_state, "IDLE");
    assert.equal(data.status.statechart.micro_state, "NONE");
    assert.equal(data.status.statechart.current_candidate_id, undefined);
    assert.match(data.status.statechart.details ?? "", /Stale snapshot ignored: cycle PID 999999999/);

    const html = renderDashboardHtml(data);
    assert.match(html, /WATCHER READY \(unknown · 42 deferred\)/);
    assert.match(html, /0 klaster · 42 deferred/);
    assert.match(html, /Stale snapshot ignored/);
  } finally {
    if (previousHome === undefined) delete process.env.MCNESS_HOME;
    else process.env.MCNESS_HOME = previousHome;
    if (previousLocalLedger === undefined) delete process.env.MCNESS_LOCAL_LEDGER;
    else process.env.MCNESS_LOCAL_LEDGER = previousLocalLedger;
  }
});
