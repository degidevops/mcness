import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { loadCaps, type CapsConfig } from "../builder/enforce/admit.ts";
import {
  loadRoutingConfig,
  validateRoutingConfig,
  type RoutingConfig,
} from "./routing.ts";
import type { CandidateProposal } from "../builder/strategy/propose.ts";
import { proposalFromJson, proposalToJson } from "./proposal-json.ts";

export type CapsField =
  | "per_cycle.max_tokens"
  | "per_cycle.max_wall_time_minutes"
  | "per_cycle.max_candidate_patches"
  | "per_cycle.min_gap_minutes"
  | "daily.max_cycles"
  | "weekly.max_tokens"
  | "weekly.max_applied_patches";

export type EnvelopeChangeRequest =
  | { kind: "caps"; updates: Partial<Record<CapsField, number>> }
  | { kind: "routing"; config: RoutingConfig };

export interface EnvelopeClassification {
  changed: boolean;
  requiresApproval: boolean;
  reasons: string[];
}

export interface EnvelopeApprovalResult {
  id: string | null;
  status: "noop" | "pending" | "approved";
  changed: boolean;
  requiresApproval: boolean;
  reasons: string[];
}

export interface EnvelopeApprovalPayload {
  candidate: CandidateProposal;
  reasons: string[];
}

const CAPS_PATH = "evolution/constitution/caps.yaml";
const ROUTING_PATH = "evolution/routing.json";

const CAPS_FIELDS: Record<CapsField, { section: string; key: string }> = {
  "per_cycle.max_tokens": { section: "per_cycle", key: "max_tokens" },
  "per_cycle.max_wall_time_minutes": { section: "per_cycle", key: "max_wall_time_minutes" },
  "per_cycle.max_candidate_patches": { section: "per_cycle", key: "max_candidate_patches" },
  "per_cycle.min_gap_minutes": { section: "per_cycle", key: "min_gap_minutes" },
  "daily.max_cycles": { section: "daily", key: "max_cycles" },
  "weekly.max_tokens": { section: "weekly", key: "max_tokens" },
  "weekly.max_applied_patches": { section: "weekly", key: "max_applied_patches" },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function capsValue(config: CapsConfig, field: CapsField): number {
  const { section, key } = CAPS_FIELDS[field];
  const group = config.caps[section as keyof CapsConfig["caps"]] as Record<string, number>;
  return group[key];
}

function setCapsValue(config: CapsConfig, field: CapsField, value: number): void {
  const { section, key } = CAPS_FIELDS[field];
  const group = config.caps[section as keyof CapsConfig["caps"]] as Record<string, number>;
  group[key] = value;
}

function parseCapsValues(raw: string): Partial<Record<CapsField, number>> {
  const result: Partial<Record<CapsField, number>> = {};
  let section: string | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const sec = /^  ([a-z_]+):\s*$/.exec(line);
    if (sec) {
      section = sec[1];
      continue;
    }
    if (!section) continue;
    const kv = /^    ([a-z_]+):\s*(\d+)\s*$/.exec(line);
    if (!kv) continue;
    const field = `${section}.${kv[1]}` as CapsField;
    if (field in CAPS_FIELDS) result[field] = Number.parseInt(kv[2], 10);
  }
  return result;
}

export function updateCapsContent(raw: string, updates: Partial<Record<CapsField, number>>): string {
  const lines = raw.split(/\r?\n/);
  const replaced = new Set<string>();
  let section: string | null = null;
  const nextLines = lines.map((line) => {
    const sec = /^  ([a-z_]+):\s*$/.exec(line);
    if (sec) {
      section = sec[1];
      return line;
    }
    if (!section) return line;
    const kv = /^(\s{4})([a-z_]+):(\s*)(\d+)(\s*)$/.exec(line);
    if (!kv) return line;
    const field = `${section}.${kv[2]}` as CapsField;
    if (!(field in updates) || updates[field] === undefined) return line;
    replaced.add(field);
    return `${kv[1]}${kv[2]}: ${updates[field]}`;
  });
  for (const [field, value] of Object.entries(updates) as [CapsField, number | undefined][]) {
    if (value === undefined) continue;
    if (!replaced.has(field)) throw new Error(`caps field not found in caps.yaml: ${field}`);
  }
  const nextRaw = nextLines.join("\n");
  const parsed = parseCapsValues(nextRaw);
  for (const [field, value] of Object.entries(updates) as [CapsField, number | undefined][]) {
    if (value === undefined) continue;
    if (parsed[field] !== value) {
      throw new Error(`failed to verify caps.yaml update for ${field}`);
    }
  }
  return nextRaw;
}

export function classifyCapsUpdates(current: CapsConfig, updates: Partial<Record<CapsField, number>>): EnvelopeClassification {
  const reasons: string[] = [];
  let changed = false;
  let requiresApproval = false;
  for (const [field, value] of Object.entries(updates) as [CapsField, number | undefined][]) {
    if (value === undefined) continue;
    if (!(field in CAPS_FIELDS)) throw new Error(`unknown caps field: ${field}`);
    if (!Number.isInteger(value) || value < 0) throw new Error(`${field} must be an integer >= 0`);
    const from = capsValue(current, field);
    if (value === from) continue;
    changed = true;
    if (field === "per_cycle.min_gap_minutes") {
      if (value < from) {
        requiresApproval = true;
        reasons.push(`Lowering ${field} (${from} -> ${value}) increases cycle rate`);
      }
    } else if (value > from) {
      requiresApproval = true;
      reasons.push(`Raising ${field} (${from} -> ${value}) increases cost or rate`);
    }
  }
  return { changed, requiresApproval, reasons };
}

export function classifyRoutingChange(current: RoutingConfig, next: RoutingConfig): EnvelopeClassification {
  const normalized = validateRoutingConfig(next);
  const changed = JSON.stringify(current) !== JSON.stringify(normalized);
  if (!changed) return { changed: false, requiresApproval: false, reasons: [] };
  return {
    changed: true,
    requiresApproval: true,
    reasons: ["Routing changes require owner approval"],
  };
}

function buildCandidate(
  root: string,
  approvalId: string,
  request: EnvelopeChangeRequest,
  proposedContent: string,
  reasons: string[],
  nowMs: number,
): CandidateProposal {
  const path = request.kind === "caps" ? CAPS_PATH : ROUTING_PATH;
  const action = existsSync(join(root, path)) ? "modify" : "create";
  return {
    id: `cand-${approvalId}`,
    target_layer: "L3",
    trigger_signature: `envelope:${request.kind}`,
    title: request.kind === "caps" ? "Update constitution caps" : "Update model routing",
    description: `Owner-approved envelope change (${request.kind}) recorded at ${new Date(nowMs).toISOString()}`,
    changes: [
      {
        path,
        action,
        content: proposedContent,
      },
    ],
    explanation: reasons.length > 0 ? reasons.join("; ") : "Safe-direction envelope change",
    owner_approval_id: approvalId,
  };
}

export async function createEnvelopeApproval(
  db: SqliteDatabase,
  root: string,
  request: EnvelopeChangeRequest,
  nowMs: number = Date.now(),
): Promise<EnvelopeApprovalResult> {
  let classification: EnvelopeClassification;
  let proposedContent: string;
  if (request.kind === "caps") {
    const current = loadCaps(root);
    classification = classifyCapsUpdates(current, request.updates);
    if (!classification.changed) {
      return { id: null, status: "noop", changed: false, requiresApproval: false, reasons: [] };
    }
    const capsPath = join(root, CAPS_PATH);
    const raw = existsSync(capsPath) ? readFileSync(capsPath, "utf8") : "";
    proposedContent = updateCapsContent(raw, request.updates);
  } else if (request.kind === "routing") {
    const current = loadRoutingConfig(root);
    classification = classifyRoutingChange(current, request.config);
    if (!classification.changed) {
      return { id: null, status: "noop", changed: false, requiresApproval: false, reasons: [] };
    }
    proposedContent = `${JSON.stringify(validateRoutingConfig(request.config), null, 2)}\n`;
  } else {
    throw new Error("unsupported envelope change request");
  }

  const approvalId = `appr-${randomUUID()}`;
  const candidate = buildCandidate(root, approvalId, request, proposedContent, classification.reasons, nowMs);
  const status = classification.requiresApproval ? "pending" : "approved";
  const iso = new Date(nowMs).toISOString();
  const decision = classification.requiresApproval ? null : "autonomous:safe-direction";
  const decidedAt = classification.requiresApproval ? null : iso;
  const payload = {
    change: request,
    reasons: classification.reasons,
    candidate: proposalToJson(candidate),
  };
  await db.run(
    `INSERT INTO mcness_approvals (id, kind, status, payload, created_at, decided_at, decision)
     VALUES (?, 'envelope', ?, ?, ?, ?, ?)`,
    approvalId,
    status,
    JSON.stringify(payload),
    iso,
    decidedAt,
    decision,
  );
  return {
    id: approvalId,
    status,
    changed: true,
    requiresApproval: classification.requiresApproval,
    reasons: classification.reasons,
  };
}

export function parseEnvelopeApprovalPayload(raw: string): EnvelopeApprovalPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const candidate = proposalFromJson(value.candidate);
  if (!candidate || !candidate.owner_approval_id) return null;
  const reasons = Array.isArray(value.reasons)
    ? value.reasons.filter((item): item is string => typeof item === "string")
    : [];
  return { candidate, reasons };
}

export function envelopeCandidatePath(candidate: CandidateProposal): string | null {
  if (candidate.changes.length !== 1) return null;
  const path = candidate.changes[0]?.path;
  return path === CAPS_PATH || path === ROUTING_PATH ? path : null;
}
