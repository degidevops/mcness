import test from "node:test";
import assert from "node:assert/strict";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createCoreModels } from "../model/catalog.ts";
import { ModelGateway, classifyModelError, type ModelUsage } from "../model/gateway.ts";
import { validateRoutingConfig } from "../model/config.ts";

function message(text: string, input = 10, output = 5): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "p",
    model: "m",
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

const providers = {
  p: {
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    models: [{ id: "m1" }, { id: "m2" }],
  },
};

test("gateway fails over primary to fallback and records usage", async () => {
  const seen: string[] = [];
  const usages: ModelUsage[] = [];
  const config = validateRoutingConfig({
    version: 1,
    virtual: { id: "auto", primary: "p/m1", fallbacks: ["p/m2"] },
    timeout_seconds: 5,
    max_retries: 0,
    cooldown: { initial_seconds: 10, max_seconds: 60, backoff_factor: 2 },
    key_pool_providers: [],
  });
  const gateway = new ModelGateway({
    config,
    credentials: { version: 1, providers: {} },
    providers,
    models: createCoreModels({ providers }),
    completeSimple: async (model) => {
      seen.push(model.id);
      if (model.id === "m1") throw new Error("429 rate limit");
      return message("fallback answer");
    },
    usageSink: (usage) => {
      usages.push(usage);
    },
  });
  const result = await gateway.complete({ role: "planner", systemPrompt: "sys", prompt: "hi" });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.text, "fallback answer");
  assert.deepEqual(result.target, { provider: "p", model: "m2" });
  assert.deepEqual(seen, ["m1", "m2"]);
  assert.equal(usages.length, 1);
  assert.equal(usages[0].role, "planner");
  assert.equal(usages[0].total_tokens, 15);
  assert.equal(usages[0].cost_usd, 0.01);
});

test("gateway rotates key pool before moving to fallback", async () => {
  const keys: (string | undefined)[] = [];
  const config = validateRoutingConfig({
    version: 1,
    virtual: { id: "auto", primary: "p/m1", fallbacks: [] },
    timeout_seconds: 5,
    max_retries: 0,
    cooldown: { initial_seconds: 10, max_seconds: 60, backoff_factor: 2 },
    key_pool_providers: ["p"],
  });
  const gateway = new ModelGateway({
    config,
    credentials: {
      version: 1,
      providers: { p: { type: "api_key", key: "k0", env: { MCNESS_EXTRA_KEYS: "k1" } } },
    },
    providers,
    models: createCoreModels({ providers }),
    completeSimple: async (_model, _context, options) => {
      keys.push(options?.apiKey);
      if (options?.apiKey === "k0") throw new Error("quota exceeded");
      return message("ok");
    },
  });
  const result = await gateway.complete({ role: "researcher", systemPrompt: "s", prompt: "p" });
  assert.equal(result.ok, true);
  assert.deepEqual(keys, ["k0", "k1"]);
});

test("gateway supports direct target and reports missing model", async () => {
  const config = validateRoutingConfig({
    version: 1,
    virtual: { id: "auto", primary: "p/m1", fallbacks: [] },
    timeout_seconds: 5,
    max_retries: 0,
    cooldown: { initial_seconds: 10, max_seconds: 60, backoff_factor: 2 },
    key_pool_providers: [],
  });
  const gateway = new ModelGateway({
    config,
    credentials: { version: 1, providers: {} },
    providers,
    models: createCoreModels({ providers }),
    completeSimple: async () => message("direct"),
  });
  const direct = await gateway.complete({ role: "x", systemPrompt: "s", prompt: "p", target: "p/m2" });
  assert.equal(direct.ok, true);
  if (direct.ok) assert.equal(direct.text, "direct");
  const missing = await gateway.complete({ role: "x", systemPrompt: "s", prompt: "p", target: "p/nope" });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.error, /model not found/);
});

test("gateway aborts timed-out attempts before trying the fallback", async () => {
  const config = validateRoutingConfig({
    version: 1,
    virtual: { id: "auto", primary: "p/m1", fallbacks: ["p/m2"] },
    timeout_seconds: 1,
    max_retries: 0,
    cooldown: { initial_seconds: 10, max_seconds: 60, backoff_factor: 2 },
    key_pool_providers: [],
  });
  config.timeout_seconds = 0.05;
  let primaryAborted = false;
  const gateway = new ModelGateway({
    config,
    credentials: { version: 1, providers: {} },
    providers,
    models: createCoreModels({ providers }),
    completeSimple: async (model, _context, options) => {
      if (model.id === "m2") return message("fallback");
      return await new Promise<AssistantMessage>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          primaryAborted = true;
          reject(new Error("aborted"));
        });
      });
    },
  });
  const result = await gateway.complete({ role: "researcher", systemPrompt: "s", prompt: "p" });
  assert.equal(result.ok, true);
  assert.equal(primaryAborted, true);
  if (result.ok) assert.equal(result.text, "fallback");
});

test("gateway aborts a timed-out direct target", async () => {
  const config = validateRoutingConfig({
    version: 1,
    virtual: { id: "auto", primary: "p/m1", fallbacks: [] },
    timeout_seconds: 1,
    max_retries: 0,
    cooldown: { initial_seconds: 10, max_seconds: 60, backoff_factor: 2 },
    key_pool_providers: [],
  });
  config.timeout_seconds = 0.05;
  let aborted = false;
  const gateway = new ModelGateway({
    config,
    credentials: { version: 1, providers: {} },
    providers,
    models: createCoreModels({ providers }),
    completeSimple: async (_model, _context, options) => {
      return await new Promise<AssistantMessage>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    },
  });
  const result = await gateway.complete({ role: "x", systemPrompt: "s", prompt: "p", target: "p/m1" });
  assert.equal(result.ok, false);
  assert.equal(aborted, true);
  if (!result.ok) assert.match(result.error, /timed out/);
});

test("error classification covers rate limit and overload", () => {
  assert.equal(classifyModelError("HTTP 429 Too Many Requests").rateLimited, true);
  assert.equal(classifyModelError("provider overloaded").rateLimited, true);
  assert.equal(classifyModelError("invalid request").rateLimited, false);
});
