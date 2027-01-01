import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

test("cli import-config refreshes routing, credentials, and models from pi agent config", () => {
  const base = mkdtempSync(join(tmpdir(), "mcness-cli-import-"));
  const home = join(base, ".mcness");
  const pi = join(base, "pi");
  mkdirSync(pi, { recursive: true });
  writeFileSync(
    join(pi, "mcrouter.json"),
    JSON.stringify({
      primary: "vsllm/a",
      fallbacks: ["vsllm/b", "nvidia/c"],
      keyPools: { vsllm: ["key-a1", "key-a2"], nvidia: ["key-n1"] },
      poolConfig: { initialCooldownSeconds: 30, maxCooldownSeconds: 1800, backoffFactor: 2 },
    }),
  );
  writeFileSync(join(pi, "auth.json"), JSON.stringify({ vsllm: { type: "api_key", key: "key-a0" } }));
  writeFileSync(
    join(pi, "models.json"),
    JSON.stringify({ providers: { vsllm: { api: "openai-completions", baseUrl: "https://example.test/v1", models: [] } } }),
  );
  const env = { ...process.env, MCNESS_HOME: base, MCNESS_PI_AGENT_DIR: pi };

  const first = spawnSync(process.execPath, [CLI, "import-config"], { encoding: "utf8", env });
  assert.equal(first.status, 0, first.stderr);
  const output = JSON.parse(first.stdout) as {
    primary: string;
    fallbacks: string[];
    key_pool_providers: string[];
  };
  assert.equal(output.primary, "vsllm/a");
  assert.deepEqual(output.fallbacks, ["vsllm/b", "nvidia/c"]);
  assert.deepEqual(output.key_pool_providers, ["nvidia", "vsllm"]);
  assert.ok(!first.stdout.includes("key-a"));

  const routingPath = join(home, "routing.json");
  const credentialsPath = join(home, "credentials.json");
  assert.equal(JSON.parse(readFileSync(routingPath, "utf8")).virtual.primary, "vsllm/a");
  const credentials = JSON.parse(readFileSync(credentialsPath, "utf8")) as {
    providers: Record<string, { key: string; env?: Record<string, string> }>;
  };
  assert.equal(credentials.providers.vsllm.key, "key-a0");
  assert.equal(credentials.providers.vsllm.env?.MCNESS_EXTRA_KEYS, "key-a1,key-a2");
  assert.equal(credentials.providers.nvidia.key, "key-n1");
  assert.equal(credentials.providers.nvidia.env, undefined);

  writeFileSync(
    join(pi, "mcrouter.json"),
    JSON.stringify({ primary: "vsllm/b", fallbacks: [], keyPools: { vsllm: ["key-a3"] } }),
  );
  const second = spawnSync(process.execPath, [CLI, "import-config"], { encoding: "utf8", env });
  assert.equal(second.status, 0, second.stderr);
  const refreshed = JSON.parse(readFileSync(routingPath, "utf8")) as {
    virtual: { primary: string; fallbacks: string[] };
    key_pool_providers: string[];
  };
  assert.equal(refreshed.virtual.primary, "vsllm/b");
  assert.deepEqual(refreshed.virtual.fallbacks, []);
  assert.deepEqual(refreshed.key_pool_providers, ["vsllm"]);

  const dryBase = join(base, "dry");
  const dry = spawnSync(process.execPath, [CLI, "import-config", "--dry-run"], {
    encoding: "utf8",
    env: { ...env, MCNESS_HOME: dryBase },
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(existsSync(join(dryBase, ".mcness", "routing.json")), false);
});

test("cli doctor with local home reports present artifacts", () => {
  const home = mkdtempSync(join(tmpdir(), "mcness-cli-ok-"));
  const env = { ...process.env, MCNESS_HOME: home, MCNESS_DB_PATH: join(home, "engine.sqlite") };
  const result = spawnSync(process.execPath, [CLI, "doctor"], { encoding: "utf8", env });
  const parsed = JSON.parse(result.stdout) as { checks: { name: string; ok: boolean }[] };
  assert.ok(parsed.checks.some((check) => check.name === "home"));
  assert.ok(ROOT.length > 0);
});
