import type { SignalCluster } from "../cluster.ts";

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
}

export function synthesizeProposal(cluster: SignalCluster): CandidateProposal | null {
  if (!cluster.qualifies_for_patch) {
    return null;
  }

  const id = `cand-${cluster.signature}-${Date.now().toString(36)}`;
  const slug = cluster.signature.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 48) || "signal";
  const safeType = cluster.type.replace(/[\r\n]+/g, " ");
  const safeSignature = cluster.signature.replace(/[\r\n]+/g, " ").slice(0, 120);
  const skillName = `mcness-mitigation-${slug}`;
  const skillPath = `evolution/artifacts/skills/${skillName}/SKILL.md`;
  const skillContent = [
    "---",
    `name: ${skillName}`,
    `description: "Mitigation guidance for repeated ${safeType} signals (signature ${safeSignature})."`,
    "---",
    "",
    `# Mitigation for ${safeType}`,
    "",
    `When signature \`${safeSignature}\` repeats, investigate the exact failed operation before changing code.`,
    "Reproduce it, identify the root cause, apply the smallest Layer 3 correction, and rerun the full benchmark gate.",
    "",
  ].join("\n");

  return {
    id,
    target_layer: "L3",
    trigger_signature: cluster.signature,
    title: `Mitigate repeated ${safeType} (signature ${safeSignature})`,
    description: `Auto-generated mitigation guidance for cluster ${safeSignature} with ${cluster.count} occurrences.`,
    changes: [
      {
        path: skillPath,
        action: "create",
        content: skillContent,
      },
    ],
    explanation: `Cluster ${safeSignature} hit threshold ${cluster.count} >= 2. Proposing a Layer 3 skill artifact with reproduce-and-verify guidance.`,
  };
}
