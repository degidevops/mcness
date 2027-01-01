import type { SwarmTaskSpec } from "./tasks.ts";
import { matchesScope } from "./worktree.ts";

export interface SwarmReviewRequest {
  task: SwarmTaskSpec;
  summary: string;
  changedFiles: string[];
  diff?: string;
}

export interface SwarmReviewVerdict {
  ok: boolean;
  reasons: string[];
  raw?: string;
}

export type SwarmReviewer = (
  request: SwarmReviewRequest
) => Promise<SwarmReviewVerdict> | SwarmReviewVerdict;

export interface ReviewGateResult {
  passed: boolean;
  reasons: string[];
  scopeViolations: string[];
}

export type ReviewPolicy = "strict" | "advisory";

export function parseReviewVerdict(text: string): SwarmReviewVerdict {
  const trimmed = text.trim();
  const failed = /^(?:VERDICT:\s*)?(?:FAIL|REJECTED)\b/i.test(trimmed) || /\bVERDICT:\s*(?:FAIL|REJECTED)\b/i.test(trimmed);
  const passed = /^(?:VERDICT:\s*)?PASS\b/i.test(trimmed) || /\bVERDICT:\s*PASS\b/i.test(trimmed);
  if (failed) return { ok: false, reasons: [trimmed], raw: text };
  if (passed) return { ok: true, reasons: [], raw: text };
  return { ok: false, reasons: [`reviewer did not return PASS: ${trimmed.slice(0, 200)}`], raw: text };
}

export async function runReviewGate(options: {
  task: SwarmTaskSpec;
  changedFiles: string[];
  summary: string;
  diff?: string;
  reviewer?: SwarmReviewer;
  policy?: ReviewPolicy;
}): Promise<ReviewGateResult> {
  const scopeViolations = options.changedFiles.filter((file) => !matchesScope(file, options.task.files));
  if (scopeViolations.length > 0) {
    return {
      passed: false,
      reasons: [`files outside task scope: ${scopeViolations.join(", ")}`],
      scopeViolations,
    };
  }
  if (!options.reviewer) {
    if (options.policy === "advisory") {
      return { passed: true, reasons: ["no reviewer configured (advisory)"], scopeViolations };
    }
    return { passed: false, reasons: ["strict review requires a reviewer"], scopeViolations };
  }
  let verdict: SwarmReviewVerdict;
  try {
    verdict = await options.reviewer({
      task: options.task,
      summary: options.summary,
      changedFiles: options.changedFiles,
      ...(options.diff !== undefined ? { diff: options.diff } : {}),
    });
  } catch (error) {
    verdict = { ok: false, reasons: [error instanceof Error ? error.message : String(error)] };
  }
  if (!verdict.ok && options.policy === "advisory") {
    return { passed: true, reasons: verdict.reasons, scopeViolations };
  }
  return { passed: verdict.ok, reasons: verdict.reasons, scopeViolations };
}
