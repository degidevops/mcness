import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { isRecord, type LocalProviderSpec } from "./catalog.ts";
import {
  expandRoutingSeed,
  loadCoreRouting,
  mcnessHome,
  type ConstitutionModels,
  type CoreCredentialsConfig,
  type McrouterConfig,
  type RoutingConfig,
} from "./config.ts";

export interface ImportLegacyOptions {
  home?: string;
  piAgentDir?: string;
  root?: string;
  write?: boolean;
  onlyMissing?: boolean;
}

export interface ImportLegacyResult {
  home: string;
  wrote: string[];
  routing: RoutingConfig;
  providerIds: string[];
  credentialProviders: string[];
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function writeJson(path: string, value: unknown, mode?: number): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", ...(mode ? { mode } : {}) });
  if (mode) chmodSync(path, mode);
}

function collectCredentials(
  auth: unknown,
  models: unknown,
  mcrouter: unknown,
): CoreCredentialsConfig {
  const providers: Record<string, Credential> = {};
  const keysByProvider = new Map<string, string[]>();
  const addKey = (providerId: string, key: unknown): void => {
    if (typeof key !== "string" || key.length === 0) return;
    const keys = keysByProvider.get(providerId) ?? [];
    if (!keys.includes(key)) keys.push(key);
    keysByProvider.set(providerId, keys);
  };

  if (isRecord(auth)) {
    for (const [providerId, entry] of Object.entries(auth)) {
      if (!isRecord(entry)) continue;
      if (entry.type === "oauth") {
        providers[providerId] = entry as unknown as Credential;
        continue;
      }
      addKey(providerId, entry.key);
      if (isRecord(entry.env)) {
        for (const value of Object.values(entry.env)) addKey(providerId, value);
      }
    }
  }
  if (isRecord(models) && isRecord(models.providers)) {
    for (const [providerId, entry] of Object.entries(models.providers)) {
      if (!isRecord(entry)) continue;
      const apiKey = entry.apiKey;
      if (typeof apiKey === "string" && apiKey.length > 0 && !apiKey.startsWith("$")) addKey(providerId, apiKey);
    }
  }
  if (isRecord(mcrouter) && isRecord(mcrouter.keyPools)) {
    for (const [providerId, pool] of Object.entries(mcrouter.keyPools)) {
      if (!Array.isArray(pool)) continue;
      for (const key of pool) addKey(providerId, key);
    }
  }

  for (const [providerId, keys] of keysByProvider) {
    if (providers[providerId]) continue;
    providers[providerId] = {
      type: "api_key",
      key: keys[0],
      ...(keys.length > 1 ? { env: { MCNESS_EXTRA_KEYS: keys.slice(1).join(",") } } : {}),
    };
  }
  return { version: 1, providers };
}

export function importLegacyConfig(options: ImportLegacyOptions = {}): ImportLegacyResult {
  const home = options.home ?? mcnessHome();
  const piAgentDir =
    options.piAgentDir ?? process.env.MCNESS_PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const models = readJson(join(piAgentDir, "models.json"));
  const auth = readJson(join(piAgentDir, "auth.json"));
  const mcrouterRaw = readJson(join(piAgentDir, "mcrouter.json"));
  const mcrouter = isRecord(mcrouterRaw) ? (mcrouterRaw as McrouterConfig) : null;
  const providers: Record<string, LocalProviderSpec> =
    isRecord(models) && isRecord(models.providers)
      ? (models.providers as Record<string, LocalProviderSpec>)
      : {};
  const credentials = collectCredentials(auth, models, mcrouterRaw);

  let constitution: ConstitutionModels = {};
  if (options.root) {
    const raw = readJson(join(options.root, "evolution", "constitution", "models.json"));
    if (isRecord(raw)) constitution = raw as ConstitutionModels;
  }
  let routing: RoutingConfig;
  try {
    routing = expandRoutingSeed(constitution, mcrouter);
  } catch {
    routing = loadCoreRouting(home);
  }

  const wrote: string[] = [];
  if (options.write !== false) {
    mkdirSync(home, { recursive: true });
    const modelsPath = join(home, "models.json");
    if (!options.onlyMissing || !existsSync(modelsPath)) {
      writeJson(modelsPath, { version: 1, providers });
      wrote.push(modelsPath);
    }
    const routingPath = join(home, "routing.json");
    if (!options.onlyMissing || !existsSync(routingPath)) {
      writeJson(routingPath, routing);
      wrote.push(routingPath);
    }
    const credentialsPath = join(home, "credentials.json");
    if (!options.onlyMissing || !existsSync(credentialsPath)) {
      writeJson(credentialsPath, credentials, 0o600);
      wrote.push(credentialsPath);
    }
  }
  return {
    home,
    wrote,
    routing,
    providerIds: Object.keys(providers).sort(),
    credentialProviders: Object.keys(credentials.providers).sort(),
  };
}

export function ensureCoreConfig(options: ImportLegacyOptions = {}): ImportLegacyResult | null {
  const home = options.home ?? mcnessHome();
  const paths = ["models.json", "routing.json", "credentials.json"].map((name) => join(home, name));
  if (paths.every((path) => existsSync(path))) return null;
  return importLegacyConfig({ ...options, home, write: true, onlyMissing: true });
}
