import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

const PROVIDER_PATTERN = /^[A-Za-z0-9_.-]+$/;
const MODEL_PATTERN = /^[A-Za-z0-9_.:\/-]+$/;
const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{8,}|nvapi-[A-Za-z0-9_-]{8,}|apiKey)/i;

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
  if (typeof value !== "object" || value === null) throw new Error("routing config must be an object");
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) throw new Error("routing config version must be 1");
  const serialized = JSON.stringify(raw);
  if (SECRET_PATTERN.test(serialized)) throw new Error("routing config must not contain credentials");
  const virtual = raw.virtual as Record<string, unknown> | undefined;
  if (!virtual || typeof virtual.id !== "string" || typeof virtual.primary !== "string") {
    throw new Error("routing config requires virtual.id and virtual.primary");
  }
  parseTarget(virtual.primary);
  const fallbacks = Array.isArray(virtual.fallbacks) ? virtual.fallbacks : [];
  if (!fallbacks.every((item) => typeof item === "string")) throw new Error("virtual.fallbacks must be strings");
  for (const fallback of fallbacks as string[]) parseTarget(fallback);
  const timeout = numberField(raw.timeout_seconds, "timeout_seconds", 1);
  const retries = numberField(raw.max_retries, "max_retries", 0);
  const cooldownRaw = raw.cooldown as Record<string, unknown> | undefined;
  if (!cooldownRaw) throw new Error("routing config requires cooldown");
  const initial = numberField(cooldownRaw.initial_seconds, "cooldown.initial_seconds", 1);
  const max = numberField(cooldownRaw.max_seconds, "cooldown.max_seconds", initial);
  const factor = numberField(cooldownRaw.backoff_factor, "cooldown.backoff_factor", 1);
  const pools = Array.isArray(raw.key_pool_providers) ? raw.key_pool_providers : [];
  if (!pools.every((item) => typeof item === "string")) throw new Error("key_pool_providers must be strings");

  return {
    version: 1,
    virtual: { id: virtual.id, primary: virtual.primary, fallbacks: fallbacks as string[] },
    timeout_seconds: timeout,
    max_retries: retries,
    cooldown: { initial_seconds: initial, max_seconds: max, backoff_factor: factor },
    key_pool_providers: pools as string[],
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
  const keyPoolProviders = poolRaw && typeof poolRaw === "object" ? Object.keys(poolRaw as Record<string, unknown>).sort() : [];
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
  // Key pools and credentials stay out of the committed seed: only provider names.
  if (JSON.stringify(config).includes("keyPools")) throw new Error("routing seed leaked key pools");
  writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return config;
}
