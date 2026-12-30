import { spawnSync } from "node:child_process";
import * as nodeModule from "node:module";
import type { CandidateProposal } from "../strategy/propose.ts";
import { normalizeSafeRelativePath } from "../path-safety.ts";
import { findGenericBoilerplate, validateSkillBodyQuality } from "../strategy/quality.ts";
import { validateCandidatePolicy } from "./admit.ts";

export interface ArtifactValidationResult {
  valid: boolean;
  reasons: string[];
}

export function validateSkillContent(content: string, path: string): { valid: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const frontmatterMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatterMatch) {
    reasons.push(`Skill ${path} missing YAML frontmatter (delimited by '---')`);
    return { valid: false, reasons };
  }
  const frontmatter = frontmatterMatch[1];
  const nameMatch = /^[ \t]*name:[ \t]*(.*?)\s*$/m.exec(frontmatter);
  const descMatch = /^[ \t]*description:[ \t]*(.*?)\s*$/m.exec(frontmatter);
  const nameValue = nameMatch?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
  const descValue = descMatch?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
  if (!nameValue) {
    reasons.push(`Skill ${path} frontmatter missing 'name' field`);
  } else if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(nameValue)) {
    reasons.push(`Skill ${path} has invalid 'name' field: ${nameValue}`);
  }
  if (!descValue) {
    reasons.push(`Skill ${path} frontmatter missing 'description' field`);
  }
  const body = content.slice(frontmatterMatch[0].length).trim();
  if (!body) {
    reasons.push(`Skill ${path} has empty instruction body`);
  } else {
    const bodyQuality = validateSkillBodyQuality(content, path);
    reasons.push(...bodyQuality.reasons);
  }
  return { valid: reasons.length === 0, reasons };
}

export function validateExtensionSyntax(content: string, path: string): { valid: boolean; reasons: string[] } {
  const reasons: string[] = [];
  let source = content;
  if (path.endsWith(".ts") || path.endsWith(".mts") || path.endsWith(".cts")) {
    const strip = (nodeModule as { stripTypeScriptTypes?: (code: string, options?: { mode?: string }) => string })
      .stripTypeScriptTypes;
    if (typeof strip !== "function") {
      reasons.push(`Extension ${path} cannot be syntax-checked: Node runtime lacks TypeScript stripping`);
      return { valid: false, reasons };
    }
    try {
      source = strip(content, { mode: "strip" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      reasons.push(`Extension ${path} has TypeScript syntax error: ${msg.split("\n")[0]}`);
      return { valid: false, reasons };
    }
  }
  const proc = spawnSync(process.execPath, ["--input-type=module", "--check"], {
    input: source,
    encoding: "utf8",
    timeout: 5000,
  });
  if (proc.status !== 0) {
    const errText = (proc.stderr || proc.stdout || "Syntax check failed").trim();
    reasons.push(`Extension ${path} has syntax error: ${errText.split("\n")[0]}`);
  }
  return { valid: reasons.length === 0, reasons };
}

const UNSAFE_EXTENSION_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\bchild_process\b/i, label: "child_process" },
  { pattern: /\bnode:(?:fs|fs\/promises|child_process|vm|worker_threads|http|https|net|dgram|tls)\b/i, label: "privileged node module" },
  { pattern: /\bfrom\s+["'](?:fs|child_process|vm|worker_threads|http|https|net|dgram|tls)(?:\/[^"']*)?["']/i, label: "privileged module import" },
  { pattern: /\brequire\s*\(/i, label: "CommonJS require()" },
  { pattern: /\b(?:eval|Function)\s*\(/, label: "dynamic code evaluation" },
  { pattern: /process\.(?:binding|env|exit|kill)\b/, label: "process escape" },
  { pattern: /\b(?:fetch|WebSocket)\s*\(/, label: "network access" },
];

export function validateExtensionSafety(content: string, path: string): { valid: boolean; reasons: string[] } {
  const reasons: string[] = [];
  for (const rule of UNSAFE_EXTENSION_PATTERNS) {
    if (rule.pattern.test(content)) {
      reasons.push(`Extension ${path} rejected by sandbox policy: forbidden ${rule.label}`);
    }
  }
  return { valid: reasons.length === 0, reasons };
}

export function validateSwarmAgentContent(content: string, path: string): { valid: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const normalized = content.replace(/\r\n/g, "\n");
  const frontmatterMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!frontmatterMatch) {
    reasons.push(`Agent spec ${path} missing YAML frontmatter (delimited by '---')`);
    return { valid: false, reasons };
  }

  const fields = new Map<string, string>();
  for (const line of frontmatterMatch[1].split("\n")) {
    if (!line.trim() || /^\s/.test(line) || line.trim().startsWith("#")) continue;
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!match) continue;
    fields.set(match[1], match[2].trim().replace(/^(["'])(.*)\1$/, "$2"));
  }

  const name = fields.get("name") ?? "";
  if (!name) {
    reasons.push(`Agent spec ${path} frontmatter missing 'name' field`);
  } else if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
    reasons.push(`Agent spec ${path} has invalid 'name' field: ${name}`);
  }
  const description = fields.get("description") ?? "";
  if (!description || description === ">" || description === "|") {
    reasons.push(`Agent spec ${path} frontmatter missing 'description' field`);
  }
  const tier = fields.get("tier") ?? "";
  if (tier && !["lead", "worker", "cheap"].includes(tier)) {
    reasons.push(`Agent spec ${path} has invalid 'tier' field: ${tier}`);
  }
  const body = normalized.slice(frontmatterMatch[0].length).trim();
  if (!body) {
    reasons.push(`Agent spec ${path} has empty system prompt body`);
  }
  return { valid: reasons.length === 0, reasons };
}

export function validateProposalArtifacts(candidate: CandidateProposal): ArtifactValidationResult {
  const reasons: string[] = [...validateCandidatePolicy(candidate)];
  const boilerplate = findGenericBoilerplate(
    [
      candidate.title,
      candidate.description,
      candidate.explanation,
      ...candidate.changes.map((change) => change.content ?? ""),
    ].join("\n")
  );
  if (boilerplate) {
    reasons.push(`Proposal contains generic boilerplate phrase: "${boilerplate}"`);
  }
  for (const ch of candidate.changes) {
    const safePath = normalizeSafeRelativePath(ch.path);
    if (!safePath) continue;
    if (ch.action === "delete") continue;
    const content = ch.content ?? "";
    if (safePath.endsWith("SKILL.md") && safePath.split("/").includes("skills")) {
      const res = validateSkillContent(content, safePath);
      if (!res.valid) reasons.push(...res.reasons);
    }
    if (safePath.split("/").includes("agents")) {
      if (!safePath.endsWith(".md")) {
        reasons.push(`Agent spec ${safePath} must be a Markdown (.md) role contract`);
      } else {
        const res = validateSwarmAgentContent(content, safePath);
        if (!res.valid) reasons.push(...res.reasons);
      }
    }
    if (
      (safePath.split("/").includes("extensions") || safePath.endsWith(".ts") || safePath.endsWith(".js")) &&
      content
    ) {
      const res = validateExtensionSyntax(content, safePath);
      if (!res.valid) reasons.push(...res.reasons);
      if (safePath.split("/").includes("extensions")) {
        const safety = validateExtensionSafety(content, safePath);
        if (!safety.valid) reasons.push(...safety.reasons);
      }
    }
    if (safePath === "AGENTS.md" && content) {
      const lines = content.replace(/\r?\n$/, "").split("\n").length;
      if (lines >= 60) {
        reasons.push(`AGENTS.md line count (${lines}) exceeds constitutional budget (<60 lines)`);
      }
    }
  }
  return { valid: reasons.length === 0, reasons };
}
