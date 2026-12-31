import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { enginePaths, openDurableStorage, openEngineViewer, openEngineWriter, type EnginePaths } from "../storage.ts";
import { drainSpool, writeSpoolRequest } from "../spool.ts";

function tempPaths(): EnginePaths {
  const dir = mkdtempSync(join(tmpdir(), "mcness-engine-"));
  return {
    home: dir,
    dbPath: join(dir, "engine.sqlite"),
    controlDir: join(dir, "control"),
    ledgerPath: join(dir, "signals.jsonl"),
    pidPath: join(dir, "daemon.pid"),
    logPath: join(dir, "daemon.log"),
  };
}

test("writer creates host schema and persists rows", async () => {
  const paths = tempPaths();
  const engine = await openEngineWriter(paths);
  await engine.db.run(
    "INSERT INTO mcness_signals (sig, signature, ts, type, session_id, detail, ingested_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    "sig-1",
    "deadbeef",
    "2026-12-31T00:00:00.000Z",
    "capability_denial",
    "sess-1",
    "{}",
    "2026-12-31T00:00:01.000Z"
  );
  await engine.close();

  const viewer = await openEngineViewer(paths);
  const rows = await viewer.db.all<{ sig: string }>("SELECT sig FROM mcness_signals");
  assert.deepEqual(rows.map((row) => row.sig), ["sig-1"]);
  await assert.rejects(() =>
    viewer.db.run(
      "INSERT INTO mcness_signals (sig, signature, ts, type, session_id, detail, ingested_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      "sig-2",
      "deadbeef",
      "2026-12-31T00:00:00.000Z",
      "capability_denial",
      "sess-1",
      "{}",
      "2026-12-31T00:00:01.000Z"
    )
  );
  await viewer.close();
});

test("rows survive a writer process that dies without closing", async () => {
  const paths = tempPaths();
  const script = `
    import { openEngineWriter } from ${JSON.stringify(new URL("../storage.ts", import.meta.url).href)};
    const engine = await openEngineWriter(${JSON.stringify(paths)});
    await engine.db.run("INSERT INTO mcness_meta (key, value, updated_at) VALUES (?, ?, ?)", "cursor", "42", "2026-12-31T00:00:00.000Z");
    process.exit(9);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8" });
  assert.equal(child.status, 9, child.stderr);

  const viewer = await openEngineViewer(paths);
  const row = await viewer.db.get<{ value: string }>("SELECT value FROM mcness_meta WHERE key = ?", "cursor");
  assert.equal(row?.value, "42");
  await viewer.close();

  const reopened = await openEngineWriter(paths);
  await reopened.db.run("INSERT INTO mcness_meta (key, value, updated_at) VALUES (?, ?, ?)", "k", "v", "2026-12-31T00:00:00.000Z");
  await reopened.close();
});

test("enginePaths honors env overrides and defaults under the mcness home", () => {
  const previous = process.env.MCNESS_DB_PATH;
  delete process.env.MCNESS_DB_PATH;
  try {
    const paths = enginePaths("/tmp/project");
    assert.ok(paths.dbPath.endsWith(join(".mcness", "engine.sqlite")));
    assert.equal(paths.controlDir, join(paths.home, "control"));
  } finally {
    if (previous !== undefined) process.env.MCNESS_DB_PATH = previous;
  }
});

test("spool requests are atomic, drained once, and invalid files are reported", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcness-spool-"));
  const written = writeSpoolRequest(dir, "approve", { approvalId: "a1" }, () => Date.parse("2026-12-31T00:00:00.000Z"));
  writeFileSync(join(dir, "broken.json"), "{not json");

  const first = drainSpool(dir);
  assert.equal(first.requests.length, 1);
  assert.deepEqual(first.requests[0], written);
  assert.deepEqual(first.invalid, ["broken.json"]);
  assert.deepEqual(readdirSync(dir), []);

  const second = drainSpool(dir);
  assert.deepEqual(second, { requests: [], invalid: [] });

  const missing = drainSpool(join(dir, "does-not-exist"));
  assert.deepEqual(missing, { requests: [], invalid: [] });
  rmSync(dir, { recursive: true, force: true });
});

test("host tables coexist with the pi-durable sqlite schema", async () => {
  const paths = tempPaths();
  const engine = await openEngineWriter(paths);
  const storage = await openDurableStorage(engine.db);
  const tables = await engine.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
  const names = tables.map((row) => row.name);
  assert.ok(names.includes("mcness_signals"));
  assert.ok(names.includes("durable_schema"));
  assert.ok(names.includes("tasks"));
  assert.ok(storage);
  await engine.close();
});
