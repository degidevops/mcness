import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  expandRoutingSeed,
  parseCredentialsConfig,
  parseTarget,
  validateRoutingConfig,
  keysForProvider,
  mcnessHome,
} from "../model/config.ts";
import { ensureCoreConfig, importLegacyConfig } from "../model/importer.ts";

test("routing seed expands mcrouter config without copying key pools or secrets", () => {
  const config = expandRoutingSeed(
    { primary: "vsllm/constitution-primary", timeout_seconds: 120, max_retries: 1 },
    {
      virtualModelId: "auto",
      primary: "vsllm/mc-primary",
      fallbacks: ["nvidia/z-ai/glm-5.3-flash"],
      keyPools: { vsllm: ["sk-secret-key-12345678"] },
      poolConfig: { initialCooldownSeconds: 15, maxCooldownSeconds: 600, backoffFactor: 3 },
    },
  );
  assert.equal(config.virtual.primary, "vsllm/mc-primary");
  assert.deepEqual(config.virtual.fallbacks, ["nvidia/z-ai/glm-5.3-flash"]);
  assert.deepEqual(config.key_pool_providers, ["vsllm"]);
  assert.deepEqual(config.cooldown, { initial_seconds: 15, max_seconds: 600, backoff_factor: 3 });
  assert.equal(JSON.stringify(config).includes("sk-secret"), false);
});

test("routing validation rejects invalid targets and embedded secrets", () => {
  assert.deepEqual(parseTarget("nvidia/z-ai/glm-5.3-flash"), {
    provider: "nvidia",
    model: "z-ai/glm-5.3-flash",
  });
  assert.throws(() => parseTarget("no-slash"), /invalid routing target/);
  assert.throws(
    () =>
      validateRoutingConfig({
        version: 1,
        virtual: { id: "auto", primary: "vsllm/a", fallbacks: [] },
        timeout_seconds: 60,
        max_retries: 1,
        cooldown: { initial_seconds: 5, max_seconds: 60, backoff_factor: 2 },
        key_pool_providers: [],
        apiKey: "sk-secret-key-12345678",
      }),
    /must not contain credentials/,
  );
});

test("credentials parser keeps keys and extra pools separate from routing", () => {
  const credentials = parseCredentialsConfig({
    providers: {
      vsllm: { type: "api_key", key: "k0", env: { A: "k1", B: "k0" } },
      nvidia: { type: "api_key", keys: ["n0", "n1"] },
    },
  });
  assert.deepEqual(keysForProvider(credentials, "vsllm"), ["k0", "k1"]);
  assert.deepEqual(keysForProvider(credentials, "nvidia"), ["n0", "n1"]);
});

test("legacy importer writes home config and merges credentials with 0600 permissions", () => {
  const base = mkdtempSync(join(tmpdir(), "mcness-import-"));
  const pi = join(base, "pi-agent");
  const home = join(base, "mcness-home");
  const root = join(base, "repo");
  mkdirSync(pi, { recursive: true });
  mkdirSync(join(root, "evolution", "constitution"), { recursive: true });
  writeFileSync(
    join(pi, "models.json"),
    JSON.stringify({
      providers: {
        vsllm: {
          api: "openai-completions",
          baseUrl: "https://example.test/v1",
          models: [{ id: "m1" }],
        },
      },
    }),
  );
  writeFileSync(join(pi, "auth.json"), JSON.stringify({ vsllm: { type: "api_key", key: "auth-key" } }));
  writeFileSync(
    join(pi, "mcrouter.json"),
    JSON.stringify({
      virtualModelId: "auto",
      primary: "vsllm/m1",
      fallbacks: [],
      keyPools: { vsllm: ["pool-key"] },
      poolConfig: { initialCooldownSeconds: 10 },
    }),
  );
  writeFileSync(
    join(root, "evolution", "constitution", "models.json"),
    JSON.stringify({ primary: "vsllm/m1", timeout_seconds: 90, max_retries: 2 }),
  );

  const result = importLegacyConfig({ home, piAgentDir: pi, root });
  assert.deepEqual(result.providerIds, ["vsllm"]);
  assert.deepEqual(result.credentialProviders, ["vsllm"]);
  assert.equal(result.routing.virtual.primary, "vsllm/m1");
  assert.equal(result.routing.key_pool_providers[0], "vsllm");
  const routingText = readFileSync(join(home, "routing.json"), "utf8");
  assert.equal(routingText.includes("pool-key"), false);
  const modelsText = readFileSync(join(home, "models.json"), "utf8");
  assert.equal(modelsText.includes("auth-key"), false);
  const credentials = JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"));
  assert.equal(credentials.providers.vsllm.key, "auth-key");
  assert.equal(credentials.providers.vsllm.env.MCNESS_EXTRA_KEYS, "pool-key");
  assert.equal(statSync(join(home, "credentials.json")).mode & 0o777, 0o600);
});


test("ensureCoreConfig fills missing files without overwriting existing ones", () => {
  const base = mkdtempSync(join(tmpdir(), "mcness-ensure-"));
  const pi = join(base, "pi-agent");
  const home = join(base, "home");
  const root = join(base, "repo");
  mkdirSync(pi, { recursive: true });
  mkdirSync(join(root, "evolution", "constitution"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(pi, "models.json"), JSON.stringify({ providers: { p: { api: "openai-completions", models: [{ id: "m" }] } } }));
  writeFileSync(join(pi, "auth.json"), JSON.stringify({ p: { type: "api_key", key: "k" } }));
  writeFileSync(join(root, "evolution", "constitution", "models.json"), JSON.stringify({ primary: "p/m" }));
  writeFileSync(join(home, "routing.json"), JSON.stringify({ version: 1, virtual: { id: "custom", primary: "p/m", fallbacks: [] }, timeout_seconds: 10, max_retries: 0, cooldown: { initial_seconds: 1, max_seconds: 2, backoff_factor: 2 }, key_pool_providers: [] }));
  const result = ensureCoreConfig({ home, piAgentDir: pi, root });
  assert.ok(result);
  assert.equal(result.wrote.includes(join(home, "routing.json")), false);
  assert.ok(result.wrote.includes(join(home, "models.json")));
  assert.ok(result.wrote.includes(join(home, "credentials.json")));
  assert.equal(JSON.parse(readFileSync(join(home, "routing.json"), "utf8")).virtual.id, "custom");
  assert.equal(ensureCoreConfig({ home, piAgentDir: pi, root }), null);
});

test("mcnessHome follows engine MCNESS_HOME root semantics", () => {
  const prev = process.env.MCNESS_HOME;
  process.env.MCNESS_HOME = "/example/root";
  try {
    assert.equal(mcnessHome(), "/example/root/.mcness");
  } finally {
    if (prev === undefined) delete process.env.MCNESS_HOME;
    else process.env.MCNESS_HOME = prev;
  }
});
