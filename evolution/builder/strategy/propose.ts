import type { SignalCluster } from "../cluster.ts";
import { extractClusterEvidenceTokens, validateProposalQuality } from "./quality.ts";

export type TargetLayer = "L1" | "L2" | "L3";

export interface FileChange {
  path: string;
  action: "modify" | "create" | "delete";
  content?: string;
  diff?: string;
}

export interface CandidateProposal {
  id: string;
  target_layer: TargetLayer;
  trigger_signature: string;
  title: string;
  description: string;
  changes: FileChange[];
  explanation: string;
  owner_approval_id?: string;
}

export function synthesizeProposal(cluster: SignalCluster): CandidateProposal | null {
  if (!cluster.qualifies_for_patch) {
    return null;
  }

  const evidenceTokens = extractClusterEvidenceTokens(cluster);
  if (evidenceTokens.length === 0) {
    return null;
  }

  const evidenceSummary = evidenceTokens.slice(0, 6).join(", ").replace(/["\\\r\n]/g, " ");
  const id = `cand-${cluster.signature}-${Date.now().toString(36)}`;
  const slug = cluster.signature.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 48) || "signal";
  const safeType = cluster.type.replace(/[\r\n]+/g, " ");
  const safeSignature = cluster.signature.replace(/[\r\n]+/g, " ").slice(0, 120);
  const skillName = `mcness-mitigation-${slug}`;
  const skillPath = `evolution/artifacts/skills/${skillName}/SKILL.md`;
  const skillContent = [
    "---",
    `name: ${skillName}`,
    `description: "Investigate repeated ${safeType} failures involving ${evidenceSummary}."`,
    "---",
    "",
    `# Investigation guide for ${safeType}`,
    "",
    "## Recorded evidence",
    `- Signature: \`${safeSignature}\` (${cluster.count} occurrences)`,
    `- Evidence tokens: \`${evidenceSummary}\``,
    "",
    "## Procedure",
    `1. Reproduce the failure using the recorded evidence (\`${evidenceSummary}\`): inspect the affected command, file path, or error output before editing.`,
    "2. Isolate the smallest Layer 3 change that addresses the observed failure; do not touch L1 constitution or L2 benchmark files.",
    "3. Verify the change with `node --test evolution/ledger/test/ evolution/bench/test/ evolution/builder/test/`.",
    "4. If the failure recurs after the change, capture the new output and revise this investigation instead of widening scope.",
    "",
  ].join("\n");

  const proposal: CandidateProposal = {
    id,
    target_layer: "L3",
    trigger_signature: cluster.signature,
    title: `Investigate repeated ${safeType} (signature ${safeSignature})`,
    description: `Grounded investigation guide for cluster ${safeSignature} with ${cluster.count} occurrences referencing evidence ${evidenceSummary}.`,
    changes: [
      {
        path: skillPath,
        action: "create",
        content: skillContent,
      },
    ],
    explanation: `Cluster ${safeSignature} hit threshold ${cluster.count} >= 2 with concrete evidence ${evidenceSummary}. Proposing a grounded Layer 3 skill artifact with reproduction and verification steps.`,
  };

  const quality = validateProposalQuality(proposal, cluster);
  if (!quality.valid) {
    return null;
  }
  return proposal;
}
