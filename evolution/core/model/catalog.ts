import type { Api, Credential, CredentialStore, Model } from "@earendil-works/pi-ai";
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

export interface ModelsFileConfig {
  providers?: Record<string, LocalProviderSpec>;
}

export interface LocalModelSpec {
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

export interface LocalProviderSpec {
  name?: unknown;
  baseUrl?: unknown;
  api?: unknown;
  apiKey?: unknown;
  headers?: unknown;
  models?: unknown;
}

const API_FACTORIES: Record<string, () => Parameters<typeof createProvider>[0]["api"]> = {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function providerAuth(providerId: string, literalApiKey?: string) {
  return {
    apiKey: {
      name: `${providerId} API key`,
      async resolve({ ctx, credential }: { ctx: { env(name: string): Promise<string | undefined> }; credential?: Credential }) {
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

function memoryCredentialStore(credentials: Record<string, Credential>): CredentialStore {
  return {
    async read(providerId: string) {
      return credentials[providerId];
    },
    async list() {
      return Object.values(credentials);
    },
    async modify() {
      throw new Error("core credential store is read-only");
    },
    async delete() {
      throw new Error("core credential store is read-only");
    },
  };
}

export interface CreateCoreModelsOptions {
  credentials?: Record<string, Credential>;
  providers?: Record<string, LocalProviderSpec>;
}

export function createCoreModels(options: CreateCoreModelsOptions = {}): MutableModels {
  const models = createModels({
    credentials: options.credentials ? memoryCredentialStore(options.credentials) : undefined,
  });
  for (const provider of builtinModels().getProviders()) {
    models.setProvider(provider);
  }
  for (const [providerId, spec] of Object.entries(options.providers ?? {})) {
    if (!isRecord(spec)) continue;
    if (typeof spec.api !== "string" || !Array.isArray(spec.models)) continue;
    const apiFactory = API_FACTORIES[spec.api];
    if (!apiFactory) continue;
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
        api: apiFactory(),
      }),
    );
  }
  return models;
}
