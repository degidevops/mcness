import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../cli.ts";

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

test("cli help and unknown commands return deterministic exit codes", async () => {
  assert.equal(await main(["help"]), 0);
  assert.equal(await main(["bogus"]), 2);
  assert.equal(await main(["daemon", "--nope"]), 1);
  assert.equal(await main(["dashboard", "--port", "abc"]), 1);
});

test("cli doctor reports environment checks and exits non-zero when home is missing", () => {
  const home = mkdtempSync(join(tmpdir(), "mcness-cli-"));
  const env = { ...process.env, MCNESS_HOME: join(home, "absent"), MCNESS_DB_PATH: join(home, "engine.sqlite") };
  const result = spawnSync(process.execPath, [CLI, "doctor"], { encoding: "utf8", env });
  assert.equal(result.status, 1);
  const parsed = JSON.parse(result.stdout) as { ok: boolean; checks: { name: string; ok: boolean }[] };
  assert.equal(parsed.ok, false);
  assert.ok(parsed.checks.some((check) => check.name === "node>=22" && check.ok));
});

test("cli start/status/stop manages background processes in the repo runtime dir", async () => {
  const home = mkdtempSync(join(tmpdir(), "mcness-cli-run-"));
  const env = { ...process.env, MCNESS_HOME: home, MCNESS_PORT: "3199" };
  const start = spawnSync(process.execPath, [CLI, "start"], { encoding: "utf8", env });
  assert.equal(start.status, 0, start.stderr);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const status = spawnSync(process.execPath, [CLI, "status"], { encoding: "utf8", env });
    const parsed = JSON.parse(status.stdout) as { daemon: { running: boolean }; dashboard: { running: boolean } };
    assert.equal(status.status, 0, status.stdout + status.stderr);
    assert.equal(parsed.daemon.running, true);
    assert.equal(parsed.dashboard.running, true);
  } finally {
    const stop = spawnSync(process.execPath, [CLI, "stop"], { encoding: "utf8", env });
    assert.equal(stop.status, 0, stop.stderr);
  }
  const after = spawnSync(process.execPath, [CLI, "status"], { encoding: "utf8", env });
  assert.equal(after.status, 1);
});

test("cli export prints read-only state JSON and never creates the database", async () => {
  const home = mkdtempSync(join(tmpdir(), "mcness-cli-export-"));
  const env = { ...process.env, MCNESS_HOME: home, MCNESS_DB_PATH: join(home, "engine.sqlite") };
  const result = spawnSync(process.execPath, [CLI, "export"], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as { counts: { signals: number } };
  assert.equal(parsed.counts.signals, 0);
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(join(home, "engine.sqlite")), false);
});

test("cli doctor with local home reports present artifacts", () => {
  const home = mkdtempSync(join(tmpdir(), "mcness-cli-ok-"));
  const env = { ...process.env, MCNESS_HOME: home, MCNESS_DB_PATH: join(home, "engine.sqlite") };
  const result = spawnSync(process.execPath, [CLI, "doctor"], { encoding: "utf8", env });
  const parsed = JSON.parse(result.stdout) as { checks: { name: string; ok: boolean }[] };
  assert.ok(parsed.checks.some((check) => check.name === "home"));
  assert.ok(ROOT.length > 0);
});
