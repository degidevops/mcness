import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngineWriter, openEngineViewer, type EnginePaths } from "../storage.ts";
import { ingestLedger, signalHash } from "../ingest.ts";
import { createPiCliAdapter } from "../adapters/pi-cli.ts";

function tempPaths(): EnginePaths {
  const dir = mkdtempSync(join(tmpdir(), "mcness-ingest-"));
  return {
    home: dir,
    dbPath: join(dir, "engine.sqlite"),
    controlDir: join(dir, "control"),
    ledgerPath: join(dir, "signals.jsonl"),
    pidPath: join(dir, "daemon.pid"),
    logPath: join(dir, "daemon.log"),
  };
}

function entry(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ts: "2026-12-31T01:00:00.000Z",
    type: "tool_error",
    session_id: "sess-a",
    entry_ref: "e1",
    task_ref: null,
    signature: "deadbeef",
    detail: { tool: "bash", message: "boom", nested: { b: 1, a: 2 } },
    ...overrides,
  });
}

test("ingest is incremental, deduplicated, and survives partial lines", async () => {
  const paths = tempPaths();
  const engine = await openEngineWriter(paths);
  writeFileSync(paths.ledgerPath, `${entry()}\n${entry()}\n`);
  const first = await ingestLedger(engine.db, paths.ledgerPath);
  assert.deepEqual({ read: first.read, inserted: first.inserted, duplicates: first.duplicates }, { read: 2, inserted: 1, duplicates: 1 });

  appendFileSync(paths.ledgerPath, `${entry({ entry_ref: "partial" })}`.slice(0, 40));
  const during = await ingestLedger(engine.db, paths.ledgerPath);
  assert.equal(during.read, 0);

  appendFileSync(paths.ledgerPath, `${entry({ entry_ref: "partial" })}`.slice(40) + "\n");
  const after = await ingestLedger(engine.db, paths.ledgerPath);
  assert.equal(after.inserted, 1);
  const rows = await engine.db.all<{ entry_ref: string }>("SELECT entry_ref FROM mcness_signals ORDER BY entry_ref");
  assert.deepEqual(rows.map((row) => row.entry_ref), ["e1", "partial"]);
  await engine.close();
});

test("ingest skips invalid entries, oversized lines, and credential-shaped payloads", async () => {
  const paths = tempPaths();
  const engine = await openEngineWriter(paths);
  const secret = entry({ entry_ref: "secret", detail: { message: "token sk-abcdefghijklmnopqrstuvwx" } });
  const huge = entry({ entry_ref: "huge", detail: { message: "x".repeat(70 * 1024) } });
  writeFileSync(paths.ledgerPath, ["not json", entry({ type: "bogus", entry_ref: "bad" }), secret, huge, entry({ entry_ref: "ok" })].join("\n") + "\n");
  const result = await ingestLedger(engine.db, paths.ledgerPath);
  assert.equal(result.read, 5);
  assert.equal(result.inserted, 1);
  assert.equal(result.skipped, 4);
  const rows = await engine.db.all<{ entry_ref: string }>("SELECT entry_ref FROM mcness_signals");
  assert.deepEqual(rows.map((row) => row.entry_ref), ["ok"]);
  await engine.close();
});

test("ingest cursor resets when the ledger is truncated", async () => {
  const paths = tempPaths();
  const engine = await openEngineWriter(paths);
  writeFileSync(paths.ledgerPath, `${entry({ entry_ref: "e1" })}\n${entry({ entry_ref: "e2" })}\n`);
  await ingestLedger(engine.db, paths.ledgerPath);
  writeFileSync(paths.ledgerPath, `${entry({ entry_ref: "e3" })}\n`);
  const result = await ingestLedger(engine.db, paths.ledgerPath);
  assert.equal(result.inserted, 1);
  await engine.close();
});

test("signal hash ignores detail key order", () => {
  const a = { ts: "t", type: "tool_error", session_id: "s", entry_ref: null, task_ref: null, signature: "deadbeef", detail: { b: 1, a: { y: 1, x: 2 } } } as never;
  const b = { ts: "t", type: "tool_error", session_id: "s", entry_ref: null, task_ref: null, signature: "deadbeef", detail: { a: { x: 2, y: 1 }, b: 1 } } as never;
  assert.equal(signalHash(a), signalHash(b));
});

test("pi-cli adapter discovers agent sessions and swarm team sessions", () => {
  const root = mkdtempSync(join(tmpdir(), "mcness-adapter-"));
  const sessions = join(root, "sessions");
  const project = join(root, "project");
  mkdirSync(join(sessions, "proj"), { recursive: true });
  mkdirSync(join(project, ".pi", "swarm", "teams", "t1", "sessions"), { recursive: true });
  writeFileSync(join(sessions, "proj", "a.jsonl"), "");
  writeFileSync(join(project, ".pi", "swarm", "teams", "t1", "sessions", "w.jsonl"), "");
  writeFileSync(join(sessions, "proj", "ignore.txt"), "x");

  const adapter = createPiCliAdapter({ sessionsRoot: sessions, projectRoot: project, agentHome: join(root, "agent") });
  assert.equal(adapter.name, "pi-cli");
  const names = adapter.listSessionFiles().map((file) => file.split("/").pop()).sort();
  assert.deepEqual(names, ["a.jsonl", "w.jsonl"]);
});

test("viewer sees ingested rows after writer closes", async () => {
  const paths = tempPaths();
  const engine = await openEngineWriter(paths);
  writeFileSync(paths.ledgerPath, `${entry()}\n`);
  await ingestLedger(engine.db, paths.ledgerPath);
  await engine.close();
  const viewer = await openEngineViewer(paths);
  const count = await viewer.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM mcness_signals");
  assert.equal(count?.n, 1);
  await viewer.close();
});
