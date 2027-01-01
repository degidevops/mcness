import { routingTargets, type RoutingConfig, type RoutingTarget } from "./config.ts";

export type CallResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; rateLimited?: boolean };

export interface RouteAttempt {
  target: RoutingTarget;
  keyIndex: number;
  error?: string;
  rateLimited?: boolean;
}

export interface RouteSuccess<T> {
  ok: true;
  value: T;
  target: RoutingTarget;
  keyIndex: number;
  attempts: RouteAttempt[];
}

export interface RouteFailure {
  ok: false;
  error: string;
  attempts: RouteAttempt[];
}

export type RouteResult<T> = RouteSuccess<T> | RouteFailure;

export interface ModelRouterOptions {
  config: RoutingConfig;
  keysFor?: (provider: string) => string[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
  maxDelayMs?: number;
}

interface CooldownEntry {
  until: number;
  durationMs: number;
}

export class ModelRouter {
  private readonly config: RoutingConfig;
  private readonly keysFor: (provider: string) => string[];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retryDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly cooldowns = new Map<string, CooldownEntry>();

  constructor(options: ModelRouterOptions) {
    this.config = options.config;
    this.keysFor = options.keysFor ?? (() => []);
    this.now = options.now ?? Date.now;
    this.retryDelayMs = options.retryDelayMs ?? 0;
    this.maxDelayMs = options.maxDelayMs ?? 30_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private keysForProvider(provider: string): (string | null)[] {
    if (!this.config.key_pool_providers.includes(provider)) return [null];
    const keys = this.keysFor(provider);
    return keys.length > 0 ? keys : [null];
  }

  private cooldownKey(target: RoutingTarget, keyIndex: number): string {
    return `${target.provider}::${target.model}::${keyIndex}`;
  }

  private availableKey(target: RoutingTarget): { keyIndex: number; key: string | null } | null {
    const keys = this.keysForProvider(target.provider);
    const now = this.now();
    for (let index = 0; index < keys.length; index += 1) {
      const entry = this.cooldowns.get(this.cooldownKey(target, index));
      if (!entry || entry.until <= now) return { keyIndex: index, key: keys[index] };
    }
    return null;
  }

  private soonestKey(target: RoutingTarget): { keyIndex: number; key: string | null } {
    const keys = this.keysForProvider(target.provider);
    let bestIndex = 0;
    let bestUntil = Number.POSITIVE_INFINITY;
    for (let index = 0; index < keys.length; index += 1) {
      const until = this.cooldowns.get(this.cooldownKey(target, index))?.until ?? 0;
      if (until < bestUntil) {
        bestUntil = until;
        bestIndex = index;
      }
    }
    return { keyIndex: bestIndex, key: keys[bestIndex] };
  }

  private penalize(target: RoutingTarget, keyIndex: number): void {
    const id = this.cooldownKey(target, keyIndex);
    const existing = this.cooldowns.get(id);
    const { initial_seconds, max_seconds, backoff_factor } = this.config.cooldown;
    const durationMs = existing
      ? Math.min(existing.durationMs * backoff_factor, max_seconds * 1000)
      : initial_seconds * 1000;
    this.cooldowns.set(id, { until: this.now() + durationMs, durationMs });
  }

  private reset(target: RoutingTarget, keyIndex: number): void {
    this.cooldowns.delete(this.cooldownKey(target, keyIndex));
  }

  async route<T>(
    call: (target: RoutingTarget, key: string | null, signal: AbortSignal) => Promise<CallResult<T>>,
    options: { signal?: AbortSignal } = {}
  ): Promise<RouteResult<T>> {
    const attempts: RouteAttempt[] = [];
    const targets = routingTargets(this.config);
    const rounds = this.config.max_retries + 1;
    let lastError = "no routing target attempted";
    let finalRound = false;

    for (let round = 0; round < rounds; round += 1) {
      finalRound = round === rounds - 1;
      if (round > 0 && this.retryDelayMs > 0) {
        if (options.signal?.aborted) return { ok: false, error: "aborted", attempts };
        await this.sleep(Math.min(this.retryDelayMs * 2 ** (round - 1), this.maxDelayMs));
      }
      for (const target of targets) {
        let slot = this.availableKey(target);
        if (!slot && finalRound) slot = this.soonestKey(target);
        while (slot) {
          const { keyIndex, key } = slot;
          if (options.signal?.aborted) {
            return { ok: false, error: "aborted", attempts };
          }
          let result: CallResult<T>;
          try {
            result = await withAbortTimeout(
              (signal) => call(target, key, signal),
              this.config.timeout_seconds * 1000,
              `${target.provider}/${target.model} timed out`,
              options.signal
            );
          } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
          if (result.ok) {
            this.reset(target, keyIndex);
            return { ok: true, value: result.value, target, keyIndex, attempts };
          }
          attempts.push({ target, keyIndex, error: result.error, rateLimited: result.rateLimited });
          lastError = result.error;
          if (!result.rateLimited) break;
          this.penalize(target, keyIndex);
          const keys = this.keysForProvider(target.provider);
          if (keys.length < 2) break;
          const next = this.availableKey(target);
          if (!next || next.keyIndex === keyIndex) break;
          slot = next;
        }
      }
    }
    return { ok: false, error: lastError, attempts };
  }
}

export async function withAbortTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  message: string,
  parentSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onParentAbort: (() => void) | undefined;
  const guard = new Promise<never>((_, reject) => {
    if (parentSignal) {
      onParentAbort = () => {
        controller.abort(parentSignal.reason);
        reject(new Error("aborted"));
      };
      if (parentSignal.aborted) onParentAbort();
      else parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    timer = setTimeout(() => {
      controller.abort(new Error(message));
      reject(new Error(message));
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), guard]);
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && onParentAbort) parentSignal.removeEventListener("abort", onParentAbort);
  }
}
