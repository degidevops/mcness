import type { SignalCluster } from "../cluster.ts";
import type { CandidateProposal } from "./propose.ts";

export interface ProposalQualityResult {
  valid: boolean;
  reasons: string[];
  evidence_tokens?: string[];
}

const GENERIC_BOILERPLATE_PATTERNS: RegExp[] = [
  /investigate the exact failed operation/i,
  /reproduce it,\s*identify the root cause/i,
  /apply the smallest layer 3 correction/i,
  /rerun the full benchmark gate/i,
  /auto-generated mitigation guidance/i,
  /mitigation guidance for repeated/i,
  /when signature\s+`?[a-z0-9._-]+`?\s+repeats/i,
  /reproduce-and-verify guidance/i,
];

const EVIDENCE_STOPWORDS = new Set([
  "agent",
  "bash",
  "check",
  "code",
  "command",
  "detail",
  "edit",
  "err",
  "error",
  "errorpreview",
  "errors",
  "exit",
  "exited",
  "fail",
  "failed",
  "failed_check",
  "failure",
  "failures",
  "false",
  "file",
  "input",
  "match",
  "message",
  "none",
  "null",
  "output",
  "path",
  "preview",
  "read",
  "repeat",
  "repeated",
  "result",
  "run",
  "running",
  "session",
  "shell",
  "status",
  "test",
  "tests",
  "timestamp",
  "tool",
  "tool_error",
  "toolname",
  "true",
  "undefined",
  "unknown",
  "user",
  "verify",
  "verified",
  "verification",
  "worker",
  "write",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

function addToken(tokens: Set<string>, raw: string): void {
  const token = raw.trim().toLowerCase();
  if (token.length < 4) return;
  if (/^\d+$/.test(token)) return;
  if (EVIDENCE_STOPWORDS.has(token)) return;
  tokens.add(token);
}

/**
 * Extracts concrete, non-generic evidence tokens from cluster sample details so a
 * candidate can be checked for grounding in the actual failure.
 */
export function extractClusterEvidenceTokens(cluster: SignalCluster): string[] {
  const strings: string[] = [];
  collectStrings(cluster.sample_details, strings);
  collectStrings(cluster.swarm_contexts ?? [], strings);

  const tokens = new Set<string>();
  for (const value of strings) {
    const text = value.replace(/\s+/g, " ").trim();
    if (!text) continue;

    for (const match of text.matchAll(/\b[A-Z][A-Z0-9_]{3,}\b/g)) addToken(tokens, match[0]);
    for (const match of text.matchAll(/(?:^|\s)(--?[a-z0-9][\w-]*)/gi)) addToken(tokens, match[1]);
    for (const match of text.matchAll(/\/?[\w.@-]+(?:\/[\w.@-]+)+/g)) addToken(tokens, match[0]);
    for (const match of text.matchAll(/[A-Za-z0-9_][A-Za-z0-9_.@-]{3,}/g)) addToken(tokens, match[0]);
  }

  return Array.from(tokens).sort((a, b) => b.length - a.length || a.localeCompare(b)).slice(0, 40);
}

export function stripSkillFrontmatter(content: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content);
  return (match ? content.slice(match[0].length) : content).trim();
}

function hasConcreteDetail(body: string): boolean {
  if (/`[^`\n]{2,}`/.test(body)) return true;
  if (/\b[\w.@-]+\/[\w./@-]+\b/.test(body)) return true;
  if (/\b[A-Z][A-Z0-9_]{3,}\b/.test(body)) return true;
  if (/--[a-z0-9][\w-]*/i.test(body)) return true;
  return false;
}

export function findGenericBoilerplate(text: string): string | null {
  for (const pattern of GENERIC_BOILERPLATE_PATTERNS) {
    const match = text.match(pattern);
    if (match) return match[0];
  }
  return null;
}

export function validateSkillBodyQuality(content: string, path: string): ProposalQualityResult {
  const reasons: string[] = [];
  const body = stripSkillFrontmatter(content);
  const compact = body.replace(/\s+/g, " ").trim();
  const words = compact ? compact.split(" ").length : 0;
  const boilerplate = findGenericBoilerplate(content);
  if (boilerplate) {
    reasons.push(`Skill ${path} contains generic boilerplate phrase: "${boilerplate}"`);
  }
  if (compact.length < 160) {
    reasons.push(`Skill ${path} body is too thin (${compact.length} chars, need >=160)`);
  }
  if (words < 25) {
    reasons.push(`Skill ${path} body is too thin (${words} words, need >=25)`);
  }
  if (!hasConcreteDetail(body)) {
    reasons.push(
      `Skill ${path} lacks concrete operational detail (command, path, error code, or backticked reference)`
    );
  }
  return { valid: reasons.length === 0, reasons };
}

function combinedProposalText(candidate: CandidateProposal): string {
  return [
    candidate.title,
    candidate.description,
    candidate.explanation,
    ...candidate.changes.map((change) => change.content ?? ""),
  ].join("\n");
}

export function validateProposalContent(candidate: CandidateProposal): ProposalQualityResult {
  const reasons: string[] = [];
  if (!candidate.id.trim()) reasons.push("Proposal id is empty");
  if (candidate.target_layer !== "L3") reasons.push("Proposal target_layer must be L3");
  if (candidate.title.trim().length < 5) reasons.push("Proposal title is too short (<5 chars)");
  if (candidate.description.trim().length < 15) reasons.push("Proposal description is too short (<15 chars)");
  if (candidate.explanation.trim().length < 15) reasons.push("Proposal explanation is too short (<15 chars)");
  if (candidate.changes.length === 0) reasons.push("Proposal has no file changes");

  const combined = combinedProposalText(candidate);
  const boilerplate = findGenericBoilerplate(combined);
  if (boilerplate) {
    reasons.push(`Proposal contains generic boilerplate phrase: "${boilerplate}"`);
  }

  for (const change of candidate.changes) {
    if (change.action === "delete") continue;
    if (!change.path.endsWith("SKILL.md") || !change.path.includes("skills")) continue;
    const skill = validateSkillBodyQuality(change.content ?? "", change.path);
    reasons.push(...skill.reasons);
  }

  return { valid: reasons.length === 0, reasons };
}

/**
 * Enforces both content quality and grounding in the triggering cluster's actual
 * sample evidence. Refuses to fabricate generic proposals when evidence is sparse.
 */
export function validateProposalQuality(
  candidate: CandidateProposal,
  cluster: SignalCluster
): ProposalQualityResult {
  const content = validateProposalContent(candidate);
  const reasons = [...content.reasons];

  if (candidate.trigger_signature !== cluster.signature) {
    reasons.push(
      `Proposal trigger_signature "${candidate.trigger_signature}" does not match cluster ${cluster.signature}`
    );
  }

  const evidenceTokens = extractClusterEvidenceTokens(cluster);
  if (evidenceTokens.length === 0) {
    reasons.push(
      `Cluster ${cluster.signature} has no concrete actionable evidence; refusing to fabricate a generic proposal`
    );
  } else {
    const searchable = combinedProposalText(candidate).toLowerCase();
    const matched = evidenceTokens.filter((token) => searchable.includes(token));
    if (matched.length === 0) {
      reasons.push(
        `Proposal is not grounded in cluster ${cluster.signature} evidence (expected reference to one of: ${evidenceTokens.slice(0, 5).join(", ")})`
      );
    }
  }

  return { valid: reasons.length === 0, reasons, evidence_tokens: evidenceTokens };
}
