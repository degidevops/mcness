import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngineWriter, type EnginePaths } from "../storage.ts";
import { collectState, renderStateHtml, startEngineDashboard } from "../dashboard.ts";
import { runDaemon } from "../daemon.ts";
import { drainSpool } from "../spool.ts";

function tempPaths(): EnginePaths {
  const dir = mkdtempSync(join(tmpdir(), "mcness-dash-"));
  return {
    home: dir,
    dbPath: join(dir, "engine.sqlite"),
    controlDir: join(dir, "control"),
    ledgerPath: join(dir, "signals.jsonl"),
    pidPath: join(dir, "daemon.pid"),
    logPath: join(dir, "daemon.log"),
  };
}

test("dashboard state reports missing database without creating it", async () => {
  const paths = tempPaths();
  const state = await collectState(paths);
  assert.deepEqual(state.counts, { signals: 0, pending: 0, decided: 0 });
  assert.equal(state.daemon.running, false);
});

test("dashboard renders escaped HTML for approvals and signals", async () => {
  const paths = tempPaths();
  const writer = await openEngineWriter(paths);
  await writer.db.run(
    "INSERT INTO mcness_approvals (id, kind, status, payload, created_at) VALUES (?, ?, ?, ?, ?)",
    "appr-<x>",
    "<script>alert(1)</script>",
    "pending",
    "{}",
    "2026-12-31T00:00:00.000Z"
  );
  await writer.db.run(
    "INSERT INTO mcness_signals (sig, signature, ts, type, session_id, entry_ref, task_ref, detail, ingested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "sig-1",
    "deadbeef",
    "2026-12-31T00:01:00.000Z",
    "tool_error",
    "sess-1",
    null,
    null,
    "{}",
    "2026-12-31T00:01:00.000Z"
  );
  await writer.close();

  const state = await collectState(paths);
  assert.equal(state.counts.signals, 1);
  assert.equal(state.counts.pending, 1);
  assert.equal(state.recentSignals[0].signature, "deadbeef");
  const html = renderStateHtml(state);
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("appr-&lt;x&gt;"));
});

test("dashboard serves state, queues actions into the spool, and validates input", async () => {
  const paths = tempPaths();
  const writer = await openEngineWriter(paths);
  await writer.db.run(
    "INSERT INTO mcness_approvals (id, kind, status, payload, created_at) VALUES (?, ?, ?, ?, ?)",
    "appr-1",
    "patch",
    "pending",
    "{}",
    "2026-12-31T00:00:00.000Z"
  );
  await writer.close();

  const server = await startEngineDashboard({ paths, port: 0 });
  try {
    const stateRes = await fetch(`${server.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as { counts: { pending: number } };
    assert.equal(state.counts.pending, 1);

    const pageRes = await fetch(`${server.url}/`);
    assert.equal(pageRes.status, 200);
    assert.match(await pageRes.text(), /Approvals/);

    const badAction = await fetch(`${server.url}/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete", approvalId: "appr-1" }),
    });
    assert.equal(badAction.status, 400);

    const badId = await fetch(`${server.url}/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "approve" }),
    });
    assert.equal(badId.status, 400);

    const queued = await fetch(`${server.url}/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "approve", approvalId: "appr-1", decision: "ok" }),
    });
    assert.equal(queued.status, 202);
    const drained = drainSpool(paths.controlDir);
    assert.equal(drained.requests.length, 1);
    assert.equal(drained.requests[0].action, "approve");
    assert.deepEqual(drained.requests[0].payload, { approvalId: "appr-1", decision: "ok" });

    const missing = await fetch(`${server.url}/nope`);
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});

test("dashboard rejects non-loopback binds", async () => {
  await assert.rejects(() => startEngineDashboard({ paths: tempPaths(), port: 0, host: "0.0.0.0" }), /loopback/);
});

test("dashboard reflects a daemon heartbeat after one tick", async () => {
  const paths = tempPaths();
  await runDaemon({ paths, once: true, tickMs: 5 });
  const writer = await openEngineWriter(paths);
  await writer.close();
  const state = await collectState(paths);
  assert.ok(state.daemon.heartbeat);
  assert.equal(state.daemon.ticks, 1);
});
