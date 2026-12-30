#!/usr/bin/env node
/**
 * Out-of-band Session Reflector (L3)
 * Scans Pi session JSONL files under ~/.pi/agent/sessions/ (or MCNESS_SESSIONS_DIR),
 * extracts tool failures, rework, capability denials, and user corrections,
 * and emits structured signals into the append-only ledger.
 */

import { existsSync, readFileSync, writeFileSync, readdirSync, appendFileSync, statSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  extractSessionCwd,
  extractSessionId,
  parseSessionJsonl,
  turnsToSignals,
  type SessionStateTracker,
} from "./reflect-core.ts";
import { getLedgerPath, getReflectStatePath } from "./ledger-path.ts";
import {
  inferSwarmContextFromSession,
  type SignalEntry,
  type SwarmContext,
} from "../ledger/core.ts";

export interface ReflectCursor {
  offset: number;
  lastTurnId?: string;
  toolsAvailable?: string[];
  sessionId?: string;
  reworkSeen?: Record<string, number>;
  pendingTurns?: number;
  lastActivityTs?: string;
  lastAssistantText?: string;
  toolNames?: Record<string, string>;
  sessionCwd?: string;
  swarm?: SwarmContext;
}

export interface ReflectState {
  sessions: Record<string, ReflectCursor>;
  lastRunTs: string;
}

export function getSessionsRoot(): string {
  return process.env.MCNESS_SESSIONS_DIR || join(homedir(), ".pi", "agent", "sessions");
}

function defaultStatePath(): string {
  return getReflectStatePath();
}

export function loadReflectState(statePath: string = defaultStatePath()): ReflectState {
  if (!existsSync(statePath)) return { sessions: {}, lastRunTs: new Date(0).toISOString() };
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf-8")) as ReflectState;
    if (!raw || typeof raw.sessions !== "object" || raw.sessions === null || Array.isArray(raw.sessions)) {
      throw new Error("invalid shape (missing sessions object)");
    }
    return { sessions: raw.sessions, lastRunTs: typeof raw.lastRunTs === "string" ? raw.lastRunTs : new Date(0).toISOString() };
  } catch (err: unknown) {
    throw new Error(`Corrupt reflect state ${statePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function saveReflectState(state: ReflectState, statePath: string = defaultStatePath()): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(state) + "\n", "utf8");
    renameSync(tmpPath, statePath);
  } catch (err: unknown) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function resetPendingTurns(statePath: string = defaultStatePath()): void {
  const state = loadReflectState(statePath);
  for (const cursor of Object.values(state.sessions)) {
    if (cursor.pendingTurns !== undefined) cursor.pendingTurns = 0;
  }
  saveReflectState(state, statePath);
}

export function findSessionFiles(baseDir: string = getSessionsRoot()): string[] {
  if (!existsSync(baseDir)) return [];
  const results: string[] = [];

  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        results.push(full);
      }
    }
  }

  try {
    walk(baseDir);
  } catch {
    // Ignore read errors
  }
  return results;
}

export function reflectSessionFile(
  filePath: string,
  cursor: ReflectCursor = { offset: 0 },
): { signals: SignalEntry[]; newCursor: ReflectCursor } {
  if (!existsSync(filePath)) {
    return { signals: [], newCursor: cursor };
  }

  const stat = statSync(filePath);
  if (cursor.offset > stat.size) {
    cursor = { offset: 0 };
  }

  const buf = readFileSync(filePath);
  const start = cursor.offset;
  const fresh = buf.subarray(start);
  const lastNewline = fresh.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    return { signals: [], newCursor: cursor };
  }
  const complete = fresh.subarray(0, lastNewline + 1);
  const unreadContent = complete.toString("utf-8");
  if (!unreadContent.trim()) {
    return { signals: [], newCursor: { ...cursor, offset: start + complete.length } };
  }

  const firstNewline = buf.indexOf(0x0a);
  const headerText =
    firstNewline === -1 ? buf.toString("utf-8") : buf.subarray(0, firstNewline + 1).toString("utf-8");
  const sessionCwd = cursor.sessionCwd ?? extractSessionCwd(headerText);
  const swarm = cursor.swarm ?? inferSwarmContextFromSession(filePath, sessionCwd);

  const turns = parseSessionJsonl(unreadContent);
  const sessionId =
    cursor.sessionId ??
    extractSessionId(unreadContent) ??
    filePath.split("/").pop()?.replace(/\.jsonl$/, "") ??
    "unknown-session";
  const initialTracker: Partial<SessionStateTracker> = {
    toolsAvailable: cursor.toolsAvailable ? new Set(cursor.toolsAvailable) : undefined,
    reworkCounts: cursor.reworkSeen ? new Map(Object.entries(cursor.reworkSeen)) : undefined,
    lastAssistantText: cursor.lastAssistantText ?? "",
    toolNames: cursor.toolNames ? new Map(Object.entries(cursor.toolNames)) : undefined,
  };

  const { signals, finalTracker } = turnsToSignals(turns, sessionId, initialTracker, swarm);
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const assistantTurns = turns.filter((t) => t.role === "assistant").length;
  const newCursor: ReflectCursor = {
    offset: start + complete.length,
    lastTurnId: lastTurn ? lastTurn.id : cursor.lastTurnId,
    toolsAvailable: Array.from(finalTracker.toolsAvailable),
    sessionId,
    reworkSeen: Object.fromEntries(finalTracker.reworkCounts),
    pendingTurns: (cursor.pendingTurns ?? 0) + assistantTurns,
    lastActivityTs: lastTurn ? lastTurn.timestamp : cursor.lastActivityTs,
    lastAssistantText: finalTracker.lastAssistantText,
    toolNames: finalTracker.toolNames ? Object.fromEntries(finalTracker.toolNames) : undefined,
    ...(sessionCwd ? { sessionCwd } : {}),
    ...(swarm ? { swarm } : {}),
  };

  return { signals, newCursor };
}

export function appendSignalsToLedger(signals: SignalEntry[], ledgerPath: string = getLedgerPath()): void {
  if (signals.length === 0) return;
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lines = signals.map((s) => JSON.stringify(s) + "\n").join("");
  appendFileSync(ledgerPath, lines);
}

export function runReflection(options?: {
  sessionsDir?: string;
  ledgerPath?: string;
  statePath?: string;
  swarmTeamsDir?: string;
}): { scannedFiles: number; signalsEmitted: number; assistantTurns: number } {
  const statePath = options?.statePath ?? defaultStatePath();
  const state = loadReflectState(statePath);
  const dir = options?.sessionsDir ?? getSessionsRoot();
  const ledger = options?.ledgerPath ?? getLedgerPath();

  const seenFiles = new Set<string>();
  const sessionFiles = findSessionFiles(dir).filter((file) => {
    if (seenFiles.has(file)) return false;
    seenFiles.add(file);
    return true;
  });
  const swarmRoot =
    options?.swarmTeamsDir ?? (options?.sessionsDir ? undefined : join(process.cwd(), ".pi", "swarm", "teams"));
  if (swarmRoot && existsSync(swarmRoot)) {
    for (const file of findSessionFiles(swarmRoot)) {
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      sessionFiles.push(file);
    }
  }
  let totalSignals = 0;
  let assistantTurns = 0;

  for (const file of sessionFiles) {
    const cursor = state.sessions[file] || { offset: 0 };
    const { signals, newCursor } = reflectSessionFile(file, cursor);
    assistantTurns += (newCursor.pendingTurns ?? 0) - (cursor.pendingTurns ?? 0);
    state.sessions[file] = newCursor;

    if (signals.length > 0) {
      appendSignalsToLedger(signals, ledger);
      totalSignals += signals.length;
    }
  }

  for (const knownFile of Object.keys(state.sessions)) {
    if (!existsSync(knownFile)) {
      delete state.sessions[knownFile];
    }
  }

  state.lastRunTs = new Date().toISOString();
  saveReflectState(state, statePath);

  return { scannedFiles: sessionFiles.length, signalsEmitted: totalSignals, assistantTurns };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log("[mcness-reflect] Scanning Pi session transcripts...");
  const res = runReflection();
  console.log(
    `[mcness-reflect] Completed: scanned ${res.scannedFiles} session files, emitted ${res.signalsEmitted} signals to ledger.`,
  );
}
