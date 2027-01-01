import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngineViewer, openEngineWriter, type EnginePaths } from "../storage.ts";
import { runDaemon, daemonRunning, summarizeDaemon } from "../daemon.ts";
import { writeSpoolRequest } from "../spool.ts";

function tempPaths(): EnginePaths {
  const dir = mkdtempSync(join(tmpdir(), "mcness-daemon-"));
  return {
    home: dir,
    dbPath: join(dir, "engine.sqlite"),
    controlDir: join(dir, "control"),
    ledgerPath: join(dir, "signals.jsonl"),
    pidPath: join(dir, "daemon.pid"),
    logPath: join(dir, "daemon.log"),
  };
}

const SIGNAL = (ref: string): string =>
  JSON.stringify({
    ts: "2026-12-31T02:00:00.000Z",
    type: "tool_error",
    session_id: "sess-d",
    entry_ref: ref,
    task_ref: null,
    signature: "deadbeef",
    detail: { message: "failed" },
  });

function writeSignal(path: string, ref: string): void {
  writeFileSync(path, `${SIGNAL(ref)}\n`, { flag: "a" });
}

test("daemon ingests ledger, writes heartbeat, and cleans up pidfile", async () => {
  const paths = tempPaths();
  writeFileSync(paths.ledgerPath, `${SIGNAL("s1")}\n`);
  await runDaemon({ paths, once: true, tickMs: 5 });

  assert.equal(existsSync(paths.pidPath), false);
  const viewer = await openEngineViewer(paths);
  const signals = await viewer.db.all<{ entry_ref: string }>("SELECT entry_ref FROM mcness_signals");
  assert.deepEqual(signals.map((s) => s.entry_ref), ["s1"]);
  const heartbeat = await viewer.db.get<{ value: string }>("SELECT value FROM mcness_meta WHERE key = 'daemon:heartbeat'");
  assert.ok(heartbeat?.value);
  await viewer.close();
});

test("daemon applies approve and reject spool requests, skipping decided approvals", async () => {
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
  await writer.db.run(
    "INSERT INTO mcness_approvals (id, kind, status, payload, created_at) VALUES (?, ?, ?, ?, ?)",
    "appr-2",
    "patch",
    "pending",
    "{}",
    "2026-12-31T00:00:00.000Z"
  );
  await writer.close();

  writeSpoolRequest(paths.controlDir, "approve", { approvalId: "appr-1", decision: "looks good" });
  writeSpoolRequest(paths.controlDir, "reject", { approvalId: "appr-2", decision: "no" });
  writeFileSync(join(paths.controlDir, "junk.json"), "not json");

  await runDaemon({ paths, once: true, tickMs: 5 });

  const viewer = await openEngineViewer(paths);
  const rows = await viewer.db.all<{ id: string; status: string; decision: string | null; decided_at: string | null }>(
    "SELECT id, status, decision, decided_at FROM mcness_approvals ORDER BY id"
  );
  assert.deepEqual(rows.map((r) => [r.id, r.status, r.decision]), [
    ["appr-1", "approved", "looks good"],
    ["appr-2", "rejected", "no"],
  ]);
  assert.ok(rows.every((row) => row.decided_at !== null));
  await viewer.close();
});

test("already-decided approvals are not overwritten", async () => {
  const paths = tempPaths();
  const writer = await openEngineWriter(paths);
  await writer.db.run(
    "INSERT INTO mcness_approvals (id, kind, status, payload, created_at, decided_at, decision) VALUES (?, ?, ?, ?, ?, ?, ?)",
    "appr-1",
    "patch",
    "approved",
    "{}",
    "2026-12-31T00:00:00.000Z",
    "2026-12-31T00:01:00.000Z",
    "first"
  );
  await writer.close();
  writeSpoolRequest(paths.controlDir, "reject", { approvalId: "appr-1", decision: "second" });
  await runDaemon({ paths, once: true, tickMs: 5 });
  const viewer = await openEngineViewer(paths);
  const row = await viewer.db.get<{ status: string; decision: string }>("SELECT status, decision FROM mcness_approvals WHERE id = 'appr-1'");
  assert.deepEqual([row?.status, row?.decision], ["approved", "first"]);
  await viewer.close();
});

test("daemon stops on a spool stop request", async () => {
  const paths = tempPaths();
  writeSpoolRequest(paths.controlDir, "stop", {});
  const started = Date.now();
  await runDaemon({ paths, tickMs: 10_000 });
  assert.ok(Date.now() - started < 5000);
  assert.equal(readAlive(paths), false);
});

function readAlive(paths: EnginePaths): boolean {
  const summary = summarizeDaemon(paths);
  return summary.alive;
}

test("daemon refuses a second instance while pidfile points at a live process", async () => {
  const paths = tempPaths();
  writeFileSync(paths.pidPath, JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }));
  assert.equal(daemonRunning(paths.pidPath)?.pid, process.ppid);
  await assert.rejects(() => runDaemon({ paths, once: true, tickMs: 5 }), /already running/);
});
