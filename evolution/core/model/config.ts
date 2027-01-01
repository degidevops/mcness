import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { isRecord, type ModelsFileConfig, type LocalProviderSpec } from "./catalog.ts";

export interface RoutingConfig {
  version: 1;
  virtual: {
    id: string;
    primary: string;
    fallbacks: string[];
  };
  timeout_seconds: number;
  max_retries: number;
  cooldown: {
    initial_seconds: number;
    max_seconds: number;
    backoff_factor: number;
  };
  key_pool_providers: string[];
}

export interface RoutingTarget {
  provider: string;
  model: string;
}

export interface CoreCredentialsConfig {
  version: 1;
  providers: Record<string, Credential>;
}

export interface CoreModelConfig {
  home: string;
  routing: RoutingConfig;
  providers: Record<string, LocalProviderSpec>;
  credentials: CoreCredentialsConfig;
}

const PROVIDER_PATTERN = /^[A-Za-z0-9_.-]+$/;
const MODEL_PATTERN = /^[A-Za-z0-9_.:\/-]+$/;
const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{8,}|nvapi-[A-Za-z0-9_-]{8,}|apiKey)/i;

export function mcnessHome(): string {
  if (process.env.MCNESS_HOME) return join(process.env.MCNESS_HOME, ".mcness");
  return join(homedir(), ".mcness");
}

export function defaultRoutingConfig(): RoutingConfig {
  return {
    version: 1,
    virtual: { id: "auto", primary: "vsllm/deepseek-v4.1-flash-1214", fallbacks: ["vsllm/claude-opus-5-6"] },
    timeout_seconds: 180,
    max_retries: 2,
    cooldown: { initial_seconds: 30, max_seconds: 1800, backoff_factor: 2 },
    key_pool_providers: [],
  };
}

export function parseTarget(target: string): RoutingTarget {
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) throw new Error(`invalid routing target: ${target}`);
  const provider = target.slice(0, slash);
  const model = target.slice(slash + 1);
  if (!PROVIDER_PATTERN.test(provider) || !MODEL_PATTERN.test(model)) {
    throw new Error(`invalid routing target: ${target}`);
  }
  return { provider, model };
}

export function validateRoutingConfig(value: unknown): RoutingConfig {
  if (!isRecord(value)) throw new Error("routing config must be an object");
  if (value.version !== 1) throw new Error("routing config version must be 1");
  if (SECRET_PATTERN.test(JSON.stringify(value))) throw new Error("routing config must not contain credentials");
  const virtual = value.virtual;
  if (!isRecord(virtual) || typeof virtual.id !== "string" || typeof virtual.primary !== "string") {
    throw new Error("routing config requires virtual.id and virtual.primary");
  }
  parseTarget(virtual.primary);
  const fallbacks = Array.isArray(virtual.fallbacks) ? virtual.fallbacks : [];
  if (!fallbacks.every((item) => typeof item === "string")) throw new Error("virtual.fallbacks must be strings");
  for (const fallback of fallbacks) parseTarget(fallback);
  const timeout = numberField(value.timeout_seconds, "timeout_seconds", 1);
  const retries = numberField(value.max_retries, "max_retries", 0);
  const cooldownRaw = value.cooldown;
  if (!isRecord(cooldownRaw)) throw new Error("routing config requires cooldown");
  const initial = numberField(cooldownRaw.initial_seconds, "cooldown.initial_seconds", 1);
  const max = numberField(cooldownRaw.max_seconds, "cooldown.max_seconds", initial);
  const factor = numberField(cooldownRaw.backoff_factor, "cooldown.backoff_factor", 1);
  const pools = Array.isArray(value.key_pool_providers) ? value.key_pool_providers : [];
  if (!pools.every((item) => typeof item === "string")) throw new Error("key_pool_providers must be strings");

  return {
    version: 1,
    virtual: { id: virtual.id, primary: virtual.primary, fallbacks },
    timeout_seconds: timeout,
    max_retries: retries,
    cooldown: { initial_seconds: initial, max_seconds: max, backoff_factor: factor },
    key_pool_providers: pools,
  };
}

function numberField(value: unknown, name: string, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new Error(`${name} must be a number >= ${min}`);
  }
  return value;
}

export function routingTargets(config: RoutingConfig): RoutingTarget[] {
  return [config.virtual.primary, ...config.virtual.fallbacks].map(parseTarget);
}

export interface ConstitutionModels {
  primary?: unknown;
  fallbacks?: unknown;
  timeout_seconds?: unknown;
  max_retries?: unknown;
}

export interface McrouterConfig {
  virtualModelId?: unknown;
  primary?: unknown;
  fallbacks?: unknown;
  keyPools?: unknown;
  poolConfig?: {
    initialCooldownSeconds?: unknown;
    maxCooldownSeconds?: unknown;
    backoffFactor?: unknown;
  };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function targetList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

export function expandRoutingSeed(constitution: ConstitutionModels, mcrouter: McrouterConfig | null): RoutingConfig {
  const virtualId = typeof mcrouter?.virtualModelId === "string" ? mcrouter.virtualModelId : "auto";
  const constitutionPrimary = typeof constitution.primary === "string" ? constitution.primary : "";
  const mcPrimary = typeof mcrouter?.primary === "string" ? mcrouter.primary : "";
  const primary = mcPrimary || constitutionPrimary;
  if (!primary) throw new Error("no primary model found in constitution or mcrouter config");
  const fallbacks = targetList(mcrouter?.fallbacks);
  const poolRaw = mcrouter?.keyPools;
  const keyPoolProviders = poolRaw && typeof poolRaw === "object" ? Object.keys(poolRaw).sort() : [];
  const poolConfig = mcrouter?.poolConfig ?? {};
  const initialSeconds = numberOr(poolConfig.initialCooldownSeconds, 30);

  return validateRoutingConfig({
    version: 1,
    virtual: { id: virtualId, primary, fallbacks },
    timeout_seconds: numberOr(constitution.timeout_seconds, 180),
    max_retries: numberOr(constitution.max_retries, 2),
    cooldown: {
      initial_seconds: initialSeconds,
      max_seconds: numberOr(poolConfig.maxCooldownSeconds, initialSeconds * 60),
      backoff_factor: numberOr(poolConfig.backoffFactor, 2),
    },
    key_pool_providers: keyPoolProviders,
  });
}

export function loadRoutingConfig(root: string = process.cwd()): RoutingConfig {
  const path = join(root, "evolution", "routing.json");
  if (!existsSync(path)) return defaultRoutingConfig();
  return validateRoutingConfig(JSON.parse(readFileSync(path, "utf8")));
}

export function writeRoutingSeed(
  root: string,
  options: { mcrouterPath?: string; outPath?: string } = {}
): RoutingConfig {
  const constitutionPath = join(root, "evolution", "constitution", "models.json");
  const mcrouterPath = options.mcrouterPath ?? join(homedir(), ".pi", "agent", "mcrouter.json");
  const outPath = options.outPath ?? join(root, "evolution", "routing.json");
  const constitution = JSON.parse(readFileSync(constitutionPath, "utf8")) as ConstitutionModels;
  const mcrouter = existsSync(mcrouterPath)
    ? (JSON.parse(readFileSync(mcrouterPath, "utf8")) as McrouterConfig)
    : null;
  const config = expandRoutingSeed(constitution, mcrouter);
  if (JSON.stringify(config).includes("keyPools")) throw new Error("routing seed leaked key pools");
  writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return config;
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function parseCredentialsConfig(raw: unknown): CoreCredentialsConfig {
  const providers: Record<string, Credential> = {};
  if (!isRecord(raw)) return { version: 1, providers };
  const source = isRecord(raw.providers) ? raw.providers : raw;
  for (const [providerId, entry] of Object.entries(source)) {
    if (!isRecord(entry)) continue;
    if (entry.type === "oauth") {
      providers[providerId] = entry as unknown as Credential;
      continue;
    }
    const keys: string[] = [];
    if (typeof entry.key === "string" && entry.key.length > 0) keys.push(entry.key);
    if (Array.isArray(entry.keys)) {
      for (const key of entry.keys) if (typeof key === "string" && key.length > 0) keys.push(key);
    }
    if (isRecord(entry.env)) {
      for (const value of Object.values(entry.env)) if (typeof value === "string" && value.length > 0) keys.push(value);
    }
    if (keys.length === 0) continue;
    providers[providerId] = {
      type: "api_key",
      key: keys[0],
      ...(keys.length > 1 ? { env: { MCNESS_EXTRA_KEYS: keys.slice(1).join(",") } } : {}),
    };
  }
  return { version: 1, providers };
}

export function loadCoreCredentials(home: string = mcnessHome()): CoreCredentialsConfig {
  const path = process.env.MCNESS_CREDENTIALS_PATH ?? join(home, "credentials.json");
  return parseCredentialsConfig(readJson(path));
}

export function loadCoreProviders(home: string = mcnessHome()): Record<string, LocalProviderSpec> {
  const path = process.env.MCNESS_MODELS_PATH ?? join(home, "models.json");
  const raw = readJson(path);
  const config = isRecord(raw) ? (raw as ModelsFileConfig) : undefined;
  return config?.providers ?? {};
}

export function loadCoreRouting(home: string = mcnessHome()): RoutingConfig {
  const path = process.env.MCNESS_ROUTING_PATH ?? join(home, "routing.json");
  const raw = readJson(path);
  if (raw === undefined) return defaultRoutingConfig();
  return validateRoutingConfig(raw);
}

export function loadCoreConfig(home: string = mcnessHome()): CoreModelConfig {
  return {
    home,
    routing: loadCoreRouting(home),
    providers: loadCoreProviders(home),
    credentials: loadCoreCredentials(home),
  };
}

export function keysForProvider(config: CoreCredentialsConfig, provider: string): string[] {
  const credential = config.providers[provider];
  if (!credential || credential.type !== "api_key") return [];
  const keys: string[] = [];
  if (credential.key) keys.push(credential.key);
  if (credential.env?.MCNESS_EXTRA_KEYS) {
    for (const key of credential.env.MCNESS_EXTRA_KEYS.split(",")) if (key) keys.push(key);
  }
  return Array.from(new Set(keys));
}
