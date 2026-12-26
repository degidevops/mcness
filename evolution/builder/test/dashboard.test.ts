import test from "node:test";
import assert from "node:assert/strict";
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
