import type { JsonValue } from "@earendil-works/chord/json";
import type { CandidateProposal, FileChange } from "../builder/strategy/propose.ts";

export interface ProposalChangeJson {
  path: string;
  action: "create" | "modify" | "delete";
  content?: string;
  diff?: string;
}

export interface ProposalJson {
  id: string;
  target_layer: "L3";
  trigger_signature: string;
  title: string;
  description: string;
  changes: ProposalChangeJson[];
  explanation: string;
  owner_approval_id?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAction(value: unknown): value is ProposalChangeJson["action"] {
  return value === "create" || value === "modify" || value === "delete";
}

export function proposalToJson(proposal: CandidateProposal): ProposalJson {
  return {
    id: proposal.id,
    target_layer: "L3",
    trigger_signature: proposal.trigger_signature,
    title: proposal.title,
    description: proposal.description,
    changes: proposal.changes.map((change) => ({
      path: change.path,
      action: isAction(change.action) ? change.action : "modify",
      ...(change.content !== undefined ? { content: change.content } : {}),
      ...(change.diff !== undefined ? { diff: change.diff } : {}),
    })),
    explanation: proposal.explanation,
    ...(proposal.owner_approval_id ? { owner_approval_id: proposal.owner_approval_id } : {}),
  };
}

export function proposalFromJson(value: unknown): CandidateProposal | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.id !== "string" || typeof value.trigger_signature !== "string") return undefined;
  if (typeof value.title !== "string" || typeof value.description !== "string") return undefined;
  if (typeof value.explanation !== "string" || !Array.isArray(value.changes)) return undefined;
  if (value.target_layer !== "L3") return undefined;
  const changes: FileChange[] = [];
  for (const raw of value.changes) {
    if (!isRecord(raw) || typeof raw.path !== "string" || !isAction(raw.action)) return undefined;
    if (raw.content !== undefined && typeof raw.content !== "string") return undefined;
    if (raw.diff !== undefined && typeof raw.diff !== "string") return undefined;
    changes.push({
      path: raw.path,
      action: raw.action,
      ...(typeof raw.content === "string" ? { content: raw.content } : {}),
      ...(typeof raw.diff === "string" ? { diff: raw.diff } : {}),
    });
  }
  if (value.owner_approval_id !== undefined && typeof value.owner_approval_id !== "string") return undefined;
  return {
    id: value.id,
    target_layer: "L3",
    trigger_signature: value.trigger_signature,
    title: value.title,
    description: value.description,
    changes,
    explanation: value.explanation,
    ...(typeof value.owner_approval_id === "string" ? { owner_approval_id: value.owner_approval_id } : {}),
  };
}

export function proposalJsonToJsonValue(value: ProposalJson): JsonValue {
  return value as unknown as JsonValue;
}
