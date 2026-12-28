#!/usr/bin/env node
/**
 * Out-of-band Session Reflector (L3)
 * Scans Pi session JSONL files under ~/.pi/agent/sessions/,
 * extracts reasoning errors, capability denials, and implicit user corrections,
 * and emits structured failure signals into ~/.mcness/signals.jsonl.
 */

import { existsSync, readFileSync, writeFileSync, readdirSync, appendFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { parseSessionJsonl, turnsToSignals, type SessionStateTracker } from "./reflect-core.ts";
import { getLedgerPath } from "./ledger-path.ts";
import { type SignalEntry } from "../../.pi/extensions/signal-recorder/core.ts";

export interface ReflectCursor {
  offset: number;
  lastTurnId?: string;
  toolsAvailable?: string[];
}

export interface ReflectState {
  sessions: Record<string, ReflectCursor>;
  lastRunTs: string;
}

const ROOT = process.cwd();
const LEDGER = getLedgerPath(ROOT);
const STATE_PATH = join(ROOT, "evolution", "builder", "reflect-state.json");
const SESSIONS_ROOT = join(homedir(), ".pi", "agent", "sessions");

export function loadReflectState(): ReflectState {
  if (existsSync(STATE_PATH)) {
    try {
      const raw = JSON.parse(readFileSync(STATE_PATH, "utf-8")) as ReflectState;
      if (raw && typeof raw.sessions === "object") {
        return raw;
      }
    } catch {
      // Return fresh state on parse error
    }
  }
  return { sessions: {}, lastRunTs: new Date(0).toISOString() };
}

export function saveReflectState(state: ReflectState): void {
  try {
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
  } catch {
    // Non-fatal
  }
}

export function findSessionFiles(baseDir: string = SESSIONS_ROOT): string[] {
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
    cursor.offset = 0; // File truncated or rotated
  }

  const fd = readFileSync(filePath, "utf-8");
  const unreadContent = fd.slice(cursor.offset);
  if (!unreadContent.trim()) {
    return { signals: [], newCursor: cursor };
  }

  const turns = parseSessionJsonl(unreadContent);
  const initialTracker: Partial<SessionStateTracker> = {
    toolsAvailable: cursor.toolsAvailable ? new Set(cursor.toolsAvailable) : undefined,
  };

  const sessionId = filePath.split("/").pop()?.replace(/\.jsonl$/, "") || "unknown-session";
  const { signals, finalTracker } = turnsToSignals(turns, sessionId, initialTracker);

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const newCursor: ReflectCursor = {
    offset: Buffer.byteLength(fd, "utf-8"),
    lastTurnId: lastTurn ? lastTurn.id : cursor.lastTurnId,
    toolsAvailable: Array.from(finalTracker.toolsAvailable),
  };

  return { signals, newCursor };
}

export function appendSignalsToLedger(signals: SignalEntry[], ledgerPath: string = LEDGER): void {
  if (signals.length === 0) return;
  const lines = signals.map((s) => JSON.stringify(s) + "\n").join("");
  appendFileSync(ledgerPath, lines);
}

export function runReflection(options?: { sessionsDir?: string; ledgerPath?: string }): {
  scannedFiles: number;
  signalsEmitted: number;
} {
  const state = loadReflectState();
  const dir = options?.sessionsDir ?? SESSIONS_ROOT;
  const ledger = options?.ledgerPath ?? LEDGER;

  const sessionFiles = findSessionFiles(dir);
  let totalSignals = 0;

  for (const file of sessionFiles) {
    const cursor = state.sessions[file] || { offset: 0 };
    const { signals, newCursor } = reflectSessionFile(file, cursor);
    state.sessions[file] = newCursor;

    if (signals.length > 0) {
      appendSignalsToLedger(signals, ledger);
      totalSignals += signals.length;
    }
  }

  state.lastRunTs = new Date().toISOString();
  saveReflectState(state);

  return { scannedFiles: sessionFiles.length, signalsEmitted: totalSignals };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log("[mcness-reflect] Scanning Pi session transcripts...");
  const res = runReflection();
  console.log(`[mcness-reflect] Completed: scanned ${res.scannedFiles} session files, emitted ${res.signalsEmitted} signals to ledger.`);
}
