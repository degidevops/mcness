import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Api, Credential, CredentialStore, Model, ProviderAuth, ProviderStreams } from "@earendil-works/pi-ai";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleInteractionsApi } from "@earendil-works/pi-ai/api/google-interactions.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { piMessagesApi } from "@earendil-works/pi-ai/api/pi-messages.lazy";

export interface EngineModelsConfig {
  agentDir?: string;
  auth?: Record<string, unknown>;
}

export function loadProviderKeys(agentDir: string = join(homedir(), ".pi", "agent")): Record<string, string[]> {
  const auth = readJson(join(agentDir, "auth.json")) ?? {};
  const models = readJson(join(agentDir, "models.json"));
  const providers = isRecord(models?.providers) ? models.providers : {};
  const keys: Record<string, string[]> = {};
  for (const [providerId, entry] of Object.entries(auth)) {
    if (!isRecord(entry)) continue;
    const found: string[] = [];
    if (entry.type === "api_key" && typeof entry.key === "string" && entry.key.length > 0) {
      found.push(entry.key);
    }
    if (isRecord(entry.env)) {
      for (const value of Object.values(entry.env)) {
        if (typeof value === "string" && value.length > 0) found.push(value);
      }
    }
    if (found.length > 0) keys[providerId] = Array.from(new Set(found));
  }
  for (const [providerId, raw] of Object.entries(providers)) {
    if (!isRecord(raw) || typeof raw.apiKey !== "string" || raw.apiKey.length === 0) continue;
    if (raw.apiKey.startsWith("$")) continue;
    const existing = keys[providerId] ?? [];
    if (!existing.includes(raw.apiKey)) keys[providerId] = [raw.apiKey, ...existing];
  }
  return keys;
}

interface LocalModelSpec {
  id?: unknown;
  name?: unknown;
  api?: unknown;
  baseUrl?: unknown;
  reasoning?: unknown;
  input?: unknown;
  contextWindow?: unknown;
  maxTokens?: unknown;
  cost?: unknown;
  compat?: unknown;
  headers?: unknown;
  thinkingLevelMap?: unknown;
  samplingParams?: unknown;
}

interface LocalProviderSpec {
  name?: unknown;
  baseUrl?: unknown;
  api?: unknown;
  apiKey?: unknown;
  headers?: unknown;
  models?: unknown;
}

const API_FACTORIES: Record<string, () => ProviderStreams> = {
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
  "google-interactions": googleInteractionsApi,
  "google-vertex": googleVertexApi,
  "mistral-conversations": mistralConversationsApi,
  "openai-codex-responses": openAICodexResponsesApi,
  "azure-openai-responses": azureOpenAIResponsesApi,
  "bedrock-converse-stream": bedrockConverseStreamApi,
  "pi-messages": piMessagesApi,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function createFileCredentialStore(agentDir: string): CredentialStore {
  const path = join(agentDir, "auth.json");
  const readAll = (): Record<string, unknown> => readJson(path) ?? {};
  return {
    async read(providerId: string): Promise<Credential | undefined> {
      const entry = readAll()[providerId];
      if (!isRecord(entry) || typeof entry.type !== "string") return undefined;
      if (entry.type === "api_key") {
        return {
          type: "api_key",
          ...(typeof entry.key === "string" ? { key: entry.key } : {}),
          ...(isRecord(entry.env) ? { env: entry.env as Record<string, string> } : {}),
        };
      }
      if (entry.type === "oauth") return entry as unknown as Credential;
      return undefined;
    },
    async list() {
      return [];
    },
    async modify() {
      throw new Error("engine credential store is read-only");
    },
    async delete() {
      throw new Error("engine credential store is read-only");
    },
  };
}

function modelFromSpec(providerId: string, spec: LocalModelSpec, provider: LocalProviderSpec): Model | undefined {
  if (typeof spec.id !== "string" || spec.id.length === 0) return undefined;
  const api =
    typeof spec.api === "string"
      ? spec.api
      : typeof provider.api === "string"
        ? provider.api
        : "openai-completions";
  const cost = isRecord(spec.cost) ? spec.cost : {};
  return {
    id: spec.id,
    name: typeof spec.name === "string" ? spec.name : spec.id,
    provider: providerId,
    baseUrl:
      typeof spec.baseUrl === "string"
        ? spec.baseUrl
        : typeof provider.baseUrl === "string"
          ? provider.baseUrl
          : "",
    api: api as Api,
    reasoning: spec.reasoning === true,
    input: Array.isArray(spec.input) ? (spec.input as ("text" | "image")[]) : ["text"],
    cost: {
      input: typeof cost.input === "number" ? cost.input : 0,
      output: typeof cost.output === "number" ? cost.output : 0,
      cacheRead: typeof cost.cacheRead === "number" ? cost.cacheRead : 0,
      cacheWrite: typeof cost.cacheWrite === "number" ? cost.cacheWrite : 0,
    },
    contextWindow: typeof spec.contextWindow === "number" ? spec.contextWindow : 128000,
    maxTokens: typeof spec.maxTokens === "number" ? spec.maxTokens : 8192,
    ...(isRecord(spec.compat) ? { compat: spec.compat } : {}),
    ...(isRecord(spec.headers) ? { headers: spec.headers as Record<string, string> } : {}),
    ...(isRecord(spec.thinkingLevelMap) ? { thinkingLevelMap: spec.thinkingLevelMap } : {}),
    ...(isRecord(spec.samplingParams) ? { samplingParams: spec.samplingParams } : {}),
  } as Model;
}

function providerAuth(providerId: string, literalApiKey?: string): ProviderAuth {
  return {
    apiKey: {
      name: `${providerId} API key`,
      async resolve({ ctx, credential }) {
        let key = credential?.key;
        if (!key && literalApiKey) {
          key = literalApiKey.startsWith("$")
            ? await ctx.env(literalApiKey.slice(1))
            : literalApiKey;
        }
        if (!key) {
          key = await ctx.env(`${providerId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}_API_KEY`);
        }
        if (!key) return undefined;
        return { auth: { apiKey: key }, source: `${providerId} api key` };
      },
    },
  };
}

export function createEngineModels(config: EngineModelsConfig = {}): MutableModels {
  const agentDir = config.agentDir ?? join(homedir(), ".pi", "agent");
  const models = createModels({ credentials: createFileCredentialStore(agentDir) });
  for (const provider of builtinModels().getProviders()) {
    models.setProvider(provider);
  }
  const local = readJson(join(agentDir, "models.json"));
  const providers = isRecord(local?.providers) ? local.providers : {};
  for (const [providerId, raw] of Object.entries(providers)) {
    if (!isRecord(raw)) continue;
    const spec = raw as LocalProviderSpec;
    if (typeof spec.api !== "string" || !Array.isArray(spec.models)) continue;
    const apiFactory = API_FACTORIES[spec.api];
    if (!apiFactory) continue;
    const api = apiFactory();
    const modelSpecs = spec.models.filter(isRecord) as LocalModelSpec[];
    const built = modelSpecs
      .map((model) => modelFromSpec(providerId, model, spec))
      .filter((model): model is Model => model !== undefined);
    if (built.length === 0) continue;
    models.setProvider(
      createProvider({
        id: providerId,
        ...(typeof spec.name === "string" ? { name: spec.name } : {}),
        ...(typeof spec.baseUrl === "string" ? { baseUrl: spec.baseUrl } : {}),
        ...(isRecord(spec.headers) ? { headers: spec.headers as Record<string, string> } : {}),
        auth: providerAuth(providerId, typeof spec.apiKey === "string" ? spec.apiKey : undefined),
        models: built,
        api,
      }),
    );
  }
  return models;
}
