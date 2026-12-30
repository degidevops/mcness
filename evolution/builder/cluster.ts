import { readFileSync, existsSync } from "node:fs";
import { getLedgerPath } from "./ledger-path.ts";
import { SIGNAL_TYPES } from "../ledger/core.ts";

export interface SignalEntry {
  ts: string;
  type: string;
  session_id: string;
  entry_ref: string | null;
  task_ref: string | null;
  signature: string;
  detail: Record<string, unknown>;
  swarm?: Record<string, unknown>;
}

export interface SignalCluster {
  signature: string;
  type: string;
  count: number;
  first_seen: string;
  last_seen: string;
  sample_details: Array<Record<string, unknown>>;
  swarm_contexts?: Array<Record<string, unknown>>;
  qualifies_for_patch: boolean;
}

export interface ClusterOptions {
  windowMs?: number;
  nowMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidSignal(value: unknown): value is SignalEntry {
  if (!isRecord(value)) return false;
  if (typeof value.ts !== "string" || value.ts.trim() === "") return false;
  if (typeof value.type !== "string" || !SIGNAL_TYPES.includes(value.type as never)) return false;
  if (typeof value.session_id !== "string" || value.session_id.trim() === "") return false;
  if (value.entry_ref !== null && value.entry_ref !== undefined && typeof value.entry_ref !== "string") return false;
  if (value.task_ref !== null && value.task_ref !== undefined && typeof value.task_ref !== "string") return false;
  if (typeof value.signature !== "string" || value.signature.trim() === "") return false;
  if (!isRecord(value.detail)) return false;
  if (value.swarm !== undefined && !isRecord(value.swarm)) return false;
  return true;
}

function timestampValue(ts: string): number {
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function readLedger(ledgerPath?: string): SignalEntry[] {
  const p = ledgerPath ?? getLedgerPath();
  if (!existsSync(p)) return [];
  const raw = readFileSync(p, "utf-8");
  const entries: SignalEntry[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isValidSignal(parsed)) {
        entries.push({
          ...parsed,
          entry_ref: parsed.entry_ref ?? null,
          task_ref: parsed.task_ref ?? null,
        });
      }
    } catch {
      // skip corrupted lines
    }
  }
  return entries;
}

export function clusterSignals(
  entries: SignalEntry[],
  minOccurrences: number = 2,
  options: ClusterOptions = {}
): SignalCluster[] {
  const windowMs = options.windowMs;
  const nowMs = options.nowMs ?? Date.now();
  const seenStateKeys = new Set<string>();

  const failureEntries: SignalEntry[] = [];
  for (const e of entries) {
    if (!isValidSignal(e)) continue;
    if (e.type === "checkpoint") continue;
    if (typeof windowMs === "number" && windowMs > 0) {
      const tsMs = timestampValue(e.ts);
      if (tsMs === 0 || nowMs - tsMs > windowMs) continue;
    }
    if (e.entry_ref) {
      const stateKey = `${e.session_id}\u0000${e.entry_ref}\u0000${e.signature}`;
      if (seenStateKeys.has(stateKey)) continue;
      seenStateKeys.add(stateKey);
    }
    failureEntries.push(e);
  }

  const map = new Map<
    string,
    {
      type: string;
      timestamps: string[];
      details: Array<Record<string, unknown>>;
      swarms: Array<Record<string, unknown>>;
    }
  >();

  for (const e of failureEntries) {
    const existing = map.get(e.signature);
    if (!existing) {
      map.set(e.signature, {
        type: e.type,
        timestamps: [e.ts],
        details: [e.detail],
        swarms: e.swarm ? [e.swarm] : [],
      });
    } else {
      existing.timestamps.push(e.ts);
      if (existing.details.length < 5) existing.details.push(e.detail);
      if (e.swarm && existing.swarms.length < 5) existing.swarms.push(e.swarm);
    }
  }

  const clusters: SignalCluster[] = [];
  for (const [sig, data] of map.entries()) {
    const sorted = [...data.timestamps].sort((a, b) => timestampValue(a) - timestampValue(b));
    const count = data.timestamps.length;
    clusters.push({
      signature: sig,
      type: data.type,
      count,
      first_seen: sorted[0],
      last_seen: sorted[sorted.length - 1],
      sample_details: data.details,
      ...(data.swarms.length > 0 ? { swarm_contexts: data.swarms } : {}),
      qualifies_for_patch: count >= minOccurrences || data.type === "gate_violation",
    });
  }

  return clusters.sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature));
}
