import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import type { SignalCluster } from "../cluster.ts";
import type { CandidateProposal } from "./propose.ts";
import type { ProposalSynthesizer } from "./synthesizer-interface.ts";
import { buildSynthesisPrompt } from "./prompt.ts";
import { validateProposalQuality } from "./quality.ts";

export interface ModelsConfig {
  primary: string;
  fallbacks: string[];
  timeout_seconds?: number;
  max_retries?: number;
  extensions?: string[];
}

export function loadModelsConfig(root: string = process.cwd()): ModelsConfig {
  const p = join(root, "evolution", "constitution", "models.json");
  if (!existsSync(p)) {
    return {
      primary: "vsllm/gemini-4-carbon",
      fallbacks: ["anthropic/claude-3-5-sonnet", "openai/gpt-4o"],
      timeout_seconds: 90,
      max_retries: 2,
    };
  }
  try {
    return JSON.parse(readFileSync(p, "utf8")) as ModelsConfig;
  } catch {
    return {
      primary: "vsllm/gemini-4-carbon",
      fallbacks: [],
      timeout_seconds: 90,
      max_retries: 1,
    };
  }
}

/**
 * Extracts and parses JSON from raw LLM output even if surrounded by markdown codeblocks.
 */
export function extractProposalJson(raw: string): CandidateProposal | null {
  const trimmed = raw.trim();
  let jsonStr = trimmed;

  // Strip markdown code block if present
  const codeBlockMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (codeBlockMatch) {
    jsonStr = codeBlockMatch[1].trim();
  } else {
    // Find first '{' and last '}'
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      jsonStr = trimmed.slice(start, end + 1);
    }
  }

  try {
    const parsed = JSON.parse(jsonStr) as CandidateProposal;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.id === "string" &&
      parsed.target_layer === "L3" &&
      typeof parsed.trigger_signature === "string" &&
      typeof parsed.title === "string" &&
      Array.isArray(parsed.changes) &&
      parsed.changes.every(
        (change) =>
          typeof change === "object" &&
          change !== null &&
          typeof change.path === "string" &&
          typeof change.action === "string" &&
          (change.content === undefined || typeof change.content === "string")
      )
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export type ExecRunner = (
  model: string,
  prompt: string,
  timeoutMs: number,
  extensions?: string[],
  signal?: AbortSignal,
) => string | Promise<string>;

export function resolveExtensionPath(extensionPath: string): string {
  if (extensionPath === "~") return homedir();
  if (extensionPath.startsWith("~/") || extensionPath.startsWith("~\\")) {
    return join(homedir(), extensionPath.slice(2));
  }
  return extensionPath;
}

/**
 * Builds headless `pi -p` arguments. Extension discovery stays disabled;
 * configured provider extensions are loaded explicitly (e.g. mcrouter).
 */
export function buildHeadlessPiArgs(
  model: string,
  prompt: string,
  extensions: string[] = [],
): string[] {
  const args = ["-p", "--model", model, "--no-extensions", "--no-session"];
  for (const extensionPath of extensions) {
    if (!extensionPath || !extensionPath.trim()) continue;
    args.push("--extension", resolveExtensionPath(extensionPath));
  }
  args.push(prompt);
  return args;
}

export function runHeadlessPi(
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() ? `: ${stderr.trim().slice(0, 500)}` : "";
          reject(new Error(`Headless pi invocation failed (${err.message})${detail}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

/**
 * Default async exec runner using headless `pi -p --model <model> <prompt>`.
 * Async execution keeps the watcher event loop free for heartbeat and timeout handling.
 */
export const defaultPiExecRunner: ExecRunner = (
  model: string,
  prompt: string,
  timeoutMs: number,
  extensions: string[] = [],
  signal?: AbortSignal,
): Promise<string> => {
  return runHeadlessPi("pi", buildHeadlessPiArgs(model, prompt, extensions), timeoutMs, signal);
};

export class HeadlessPiSynthesizer implements ProposalSynthesizer {
  public readonly name = "headless-pi-synthesizer";
  private readonly config: ModelsConfig;
  private readonly execRunner: ExecRunner;
  private lastTokensUsed = 0;

  constructor(config?: ModelsConfig, execRunner: ExecRunner = defaultPiExecRunner) {
    this.config = config ?? loadModelsConfig();
    this.execRunner = execRunner;
  }

  getLastTokenUsage(): number {
    return this.lastTokensUsed;
  }

  async synthesize(cluster: SignalCluster, context?: Record<string, unknown>): Promise<CandidateProposal | null> {
    this.lastTokensUsed = 0;
    if (!cluster.qualifies_for_patch) {
      return null;
    }

    const rawSignal = context?.signal;
    const signal = rawSignal instanceof AbortSignal ? rawSignal : undefined;
    const prompt = buildSynthesisPrompt(cluster, context);
    const candidateModels = [this.config.primary, ...(this.config.fallbacks ?? [])];
    const configuredTimeoutMs = Math.max(1, (this.config.timeout_seconds ?? 90) * 1000);
    const timeoutMs = Math.min(configuredTimeoutMs, 180_000);
    const maxAttemptsPerModel = Math.min(1 + Math.max(0, Math.floor(this.config.max_retries ?? 0)), 2);

    for (const model of candidateModels) {
      for (let attempt = 0; attempt < maxAttemptsPerModel; attempt++) {
        if (signal?.aborted) return null;
        let rawOutput: string;
        try {
          rawOutput = await this.execRunner(model, prompt, timeoutMs, this.config.extensions, signal);
        } catch {
          if (signal?.aborted) return null;
          continue;
        }
        this.lastTokensUsed += Math.ceil((prompt.length + rawOutput.length) / 4);
        const candidate = extractProposalJson(rawOutput);
        if (candidate) {
          candidate.trigger_signature = cluster.signature;
          if (validateProposalQuality(candidate, cluster).valid) {
            return candidate;
          }
        }
      }
    }

    return null;
  }
}
