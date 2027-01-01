import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { createCoreModels } from "./catalog.ts";
import {
  keysForProvider,
  parseTarget,
  type CoreCredentialsConfig,
  type CoreModelConfig,
  type RoutingConfig,
  type RoutingTarget,
} from "./config.ts";
import { ModelRouter, withAbortTimeout, type RouteAttempt, type RouteResult } from "./router.ts";

export interface ModelUsage {
  provider: string;
  model: string;
  role: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cost_usd: number;
  created_at: string;
}

export type UsageSink = (usage: ModelUsage) => void | Promise<void>;

export interface ModelGatewayCompleteRequest {
  role: string;
  systemPrompt: string;
  prompt: string;
  signal?: AbortSignal;
  target?: string;
}

export type ModelGatewayCompleteResult =
  | {
      ok: true;
      text: string;
      usage: ModelUsage;
      target: RoutingTarget;
      attempts: RouteAttempt[];
    }
  | { ok: false; error: string; attempts: RouteAttempt[] };

export type CompleteSimpleFn = (
  model: Model<Api>,
  context: Context,
  options?: { signal?: AbortSignal; apiKey?: string }
) => Promise<AssistantMessage>;

export interface ModelGatewayOptions {
  config: RoutingConfig;
  credentials: CoreCredentialsConfig;
  providers?: CoreModelConfig["providers"];
  models?: MutableModels;
  completeSimple?: CompleteSimpleFn;
  usageSink?: UsageSink;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
  maxDelayMs?: number;
}

export function classifyModelError(message: string): { rateLimited: boolean } {
  return {
    rateLimited: /rate.?limit|429|quota|too many requests|overloaded|resource_exhausted/i.test(message),
  };
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function toUsage(message: AssistantMessage, role: string, target: RoutingTarget, now: () => number): ModelUsage {
  const usage = message.usage;
  return {
    provider: target.provider,
    model: target.model,
    role,
    input_tokens: usage.input,
    output_tokens: usage.output,
    cache_read_tokens: usage.cacheRead,
    cache_write_tokens: usage.cacheWrite,
    total_tokens: usage.totalTokens,
    cost_usd: usage.cost.total,
    created_at: new Date(now()).toISOString(),
  };
}

export class ModelGateway {
  readonly config: RoutingConfig;
  readonly credentials: CoreCredentialsConfig;
  private readonly models: MutableModels;
  private readonly completeSimple: CompleteSimpleFn;
  private readonly usageSink?: UsageSink;
  private readonly now: () => number;
  private readonly router: ModelRouter;

  constructor(options: ModelGatewayOptions) {
    this.config = options.config;
    this.credentials = options.credentials;
    this.models =
      options.models ??
      createCoreModels({
        credentials: options.credentials.providers,
        providers: options.providers,
      });
    this.completeSimple =
      options.completeSimple ??
      ((model, context, requestOptions) => this.models.completeSimple(model, context, requestOptions));
    this.usageSink = options.usageSink;
    this.now = options.now ?? Date.now;
    this.router = new ModelRouter({
      config: options.config,
      keysFor: (provider) => keysForProvider(options.credentials, provider),
      now: options.now,
      sleep: options.sleep,
      retryDelayMs: options.retryDelayMs,
      maxDelayMs: options.maxDelayMs,
    });
  }

  async complete(request: ModelGatewayCompleteRequest): Promise<ModelGatewayCompleteResult> {
    const context: Context = {
      systemPrompt: request.systemPrompt,
      messages: [{ role: "user", content: request.prompt, timestamp: this.now() }],
    };
    const invoke = async (target: RoutingTarget, key: string | null, signal: AbortSignal) => {
      const model = this.models.getModel(target.provider, target.model);
      if (!model) return { ok: false as const, error: `model not found: ${target.provider}/${target.model}` };
      try {
        const message = await this.completeSimple(model, context, {
          signal,
          ...(key ? { apiKey: key } : {}),
        });
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          const detail = message.errorMessage ?? `request ${message.stopReason}`;
          return { ok: false as const, error: detail, ...classifyModelError(detail) };
        }
        return { ok: true as const, value: message };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { ok: false as const, error: detail, ...classifyModelError(detail) };
      }
    };

    let routed: RouteResult<AssistantMessage>;
    if (request.target) {
      let target: RoutingTarget;
      try {
        target = parseTarget(request.target);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error), attempts: [] };
      }
      let result: Awaited<ReturnType<typeof invoke>>;
      try {
        result = await withAbortTimeout(
          (signal) => invoke(target, null, signal),
          this.config.timeout_seconds * 1000,
          `${target.provider}/${target.model} timed out`,
          request.signal
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        result = { ok: false, error: detail, ...classifyModelError(detail) };
      }
      routed = result.ok
        ? { ok: true, value: result.value, target, keyIndex: 0, attempts: [] }
        : {
            ok: false,
            error: result.error,
            attempts: [{ target, keyIndex: 0, error: result.error, rateLimited: result.rateLimited }],
          };
    } else {
      routed = await this.router.route(invoke, { signal: request.signal });
    }
    if (!routed.ok) return { ok: false, error: routed.error, attempts: routed.attempts };
    const usage = toUsage(routed.value, request.role, routed.target, this.now);
    if (this.usageSink) await this.usageSink(usage);
    return {
      ok: true,
      text: assistantText(routed.value),
      usage,
      target: routed.target,
      attempts: routed.attempts,
    };
  }
}
