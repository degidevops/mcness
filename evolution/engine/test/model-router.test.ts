import { test } from "node:test";
import assert from "node:assert/strict";
import { ModelRouter, type CallResult } from "../model-router.ts";
import { defaultRoutingConfig, expandRoutingSeed, parseTarget, routingTargets, validateRoutingConfig, type RoutingConfig } from "../routing.ts";

function config(overrides: Partial<RoutingConfig> = {}): RoutingConfig {
  const base = defaultRoutingConfig();
  return { ...base, timeout_seconds: 1, max_retries: 1, cooldown: { initial_seconds: 30, max_seconds: 120, backoff_factor: 2 }, ...overrides };
}

test("routing config parses targets and rejects credentials", () => {
  assert.deepEqual(parseTarget("vsllm/MiniMax-M3"), { provider: "vsllm", model: "MiniMax-M3" });
  assert.throws(() => parseTarget("noslash"), /invalid routing target/);
  assert.throws(() => validateRoutingConfig({ ...defaultRoutingConfig(), apiKey: "sk-abcdefghijklmnop" }), /credentials/);
  assert.throws(() => validateRoutingConfig({ ...defaultRoutingConfig(), version: 2 }), /version/);
  assert.deepEqual(routingTargets(config()).map((t) => `${t.provider}/${t.model}`), ["vsllm/deepseek-v4.1-flash-1214", "vsllm/claude-opus-5-6"]);
});

test("router falls back to the next target when the primary fails", async () => {
  const router = new ModelRouter({ config: config() });
  const called: string[] = [];
  const result = await router.route<string>(async (target) => {
    called.push(`${target.provider}/${target.model}`);
    if (target.model.includes("flash")) return { ok: false, error: "upstream 500" };
    return { ok: true, value: "second" };
  });
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.value, "second");
  assert.deepEqual(called, ["vsllm/deepseek-v4.1-flash-1214", "vsllm/claude-opus-5-6"]);
});

test("router rotates keys on rate limits and cools penalized keys", async () => {
  let now = 1_000_000;
  const router = new ModelRouter({
    config: config({ max_retries: 0, virtual: { id: "auto", primary: "vsllm/m1", fallbacks: [] }, key_pool_providers: ["vsllm"] }),
    keysFor: () => ["k0", "k1"],
    now: () => now,
  });
  const seen: (string | null)[] = [];
  const first = await router.route<string>(async (_target, key) => {
    seen.push(key);
    return key === "k0" ? { ok: false, error: "429", rateLimited: true } : { ok: true, value: "ok" };
  });
  assert.equal(first.ok, true);
  assert.deepEqual(seen, ["k0", "k1"]);

  seen.length = 0;
  const second = await router.route<string>(async (_target, key) => {
    seen.push(key);
    return { ok: true, value: "ok" };
  });
  assert.equal(second.ok, true);
  assert.deepEqual(seen, ["k1"]);

  now += 31_000;
  seen.length = 0;
  await router.route<string>(async (_target, key) => {
    seen.push(key);
    return { ok: true, value: "ok" };
  });
  assert.deepEqual(seen, ["k0"]);
});

test("cooldown backs off exponentially up to the configured cap", async () => {
  let now = 1_000_000;
  const router = new ModelRouter({
    config: config({ max_retries: 0, virtual: { id: "auto", primary: "vsllm/m1", fallbacks: [] }, key_pool_providers: ["vsllm"] }),
    keysFor: () => ["k0"],
    now: () => now,
  });
  const fail: CallResult<string> = { ok: false, error: "429", rateLimited: true };
  const observed: number[] = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const result = await router.route<string>(async (_target, key) => {
      observed.push(key === "k0" ? 1 : 0);
      return fail;
    });
    assert.equal(result.ok, false);
    now += 1;
  }
  assert.deepEqual(observed, [1, 1, 1, 1]);
  // After 4 rate limits the key must still be cooling 4 minutes later, then recover.
  now = 1_000_000 + 4 * 60_000 + 10_000;
  let used = false;
  const recovered = await router.route<string>(async () => {
    used = true;
    return { ok: true, value: "back" };
  });
  assert.equal(recovered.ok, true);
  assert.equal(used, true);
});

test("router times out slow calls and reports all attempts", async () => {
  const router = new ModelRouter({
    config: config({ timeout_seconds: 0.05, max_retries: 0, virtual: { id: "auto", primary: "vsllm/m1", fallbacks: ["vsllm/m2"] } }),
  });
  const result = await router.route<string>(async () => new Promise<CallResult<string>>(() => {}));
  assert.equal(result.ok, false);
  assert.equal(result.attempts.length, 2);
  assert.match(result.attempts[0].error ?? "", /timed out/);
});

test("routing seed expands constitution and mcrouter configs deterministically", () => {
  const config = expandRoutingSeed(
    { primary: "mcrouter/auto", fallbacks: [], timeout_seconds: 90, max_retries: 3 },
    {
      virtualModelId: "auto",
      primary: "vsllm/deepseek-v4.1-flash-1214",
      fallbacks: ["vsllm/claude-opus-5-6", "nvidia/z-ai/glm-5.3-flash"],
      keyPools: { nvidia: ["nvapi-secret"], vsllm: ["sk-secret"] },
      poolConfig: { initialCooldownSeconds: 30, maxCooldownSeconds: 1800, backoffFactor: 2 },
    }
  );
  assert.deepEqual(config.virtual, {
    id: "auto",
    primary: "vsllm/deepseek-v4.1-flash-1214",
    fallbacks: ["vsllm/claude-opus-5-6", "nvidia/z-ai/glm-5.3-flash"],
  });
  assert.equal(config.timeout_seconds, 90);
  assert.equal(config.max_retries, 3);
  assert.deepEqual(config.cooldown, { initial_seconds: 30, max_seconds: 1800, backoff_factor: 2 });
  assert.deepEqual(config.key_pool_providers, ["nvidia", "vsllm"]);
  assert.ok(!JSON.stringify(config).includes("secret"));
});

test("routing seed falls back to the constitution when mcrouter config is absent", () => {
  const config = expandRoutingSeed({ primary: "vsllm/MiniMax-M3", timeout_seconds: 45, max_retries: 0 }, null);
  assert.equal(config.virtual.primary, "vsllm/MiniMax-M3");
  assert.deepEqual(config.virtual.fallbacks, []);
  assert.deepEqual(config.key_pool_providers, []);
});
