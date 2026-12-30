/**
 * Signal ledger core — pure logic, no pi imports, unit-testable with node --test.
 * Shared by the out-of-band reflector, watcher, benchmark tasks, and builder.
 */

import { basename } from "node:path";

export const SIGNAL_TYPES = [
  "tool_error",
  "user_correction",
  "gate_violation",
  "failed_check",
  "rework",
  "checkpoint",
] as const;
export type SignalType = (typeof SIGNAL_TYPES)[number];

export interface SwarmContext {
  agent?: string;
  team?: string;
  taskId?: string;
  worktree?: string;
}

export interface SignalEntry {
  ts: string;
  type: SignalType;
  session_id: string;
  entry_ref: string | null;
  task_ref: string | null;
  signature: string;
  detail: Record<string, unknown>;
  swarm?: SwarmContext;
}

export const DEFAULTS = {
  idleMinutes: 15,
  turnThreshold: 20,
  fallbackHours: 6,
} as const;

export const CORRECTION_RE =
  /\b(that'?s?\s+(wrong|not\s+right|incorrect)|no,?\s+(that'?s|you)|bukan\s+itu|salah|you\s+mis(took|understood)|should\s+(be|have)\s+been|i\s+(didn'?t|do\s*n't)\s+(ask|want|say)|tolong\s+(jangan|ulangi|perbaiki)|revisi|undo|kembali(like)?kan)\b/i;

export const FAILED_CHECK_RE =
  /\b(?:(?i:\d+\s+tests?\s+failed|assertionerror|error:\s|exit\s+code\s+[1-9]|build\s+failed|command\s+failed|npm\s+err!)|FAIL(?:ED|URE)?\b(?!\s*\d))/v;

export function hashSignature(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i++) {
    h = ((h << 5) + h + input.charCodeAt(i)) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function readSwarmContext(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): SwarmContext | undefined {
  const teamDir = env.PI_SWARM_TEAM_DIR?.trim() || undefined;
  const agent = env.PI_SWARM_MATE?.trim() || env.PI_SWARM_AGENT?.trim() || undefined;
  const team = env.PI_SWARM_TEAM?.trim() || (teamDir ? basename(teamDir) : undefined);
  const taskId = env.PI_SWARM_TASK_ID?.trim() || undefined;
  const worktree = env.PI_SWARM_WORKTREE?.trim() || (agent || team || taskId ? cwd : undefined);

  const context: SwarmContext = {};
  if (agent) context.agent = agent;
  if (team) context.team = team;
  if (taskId) context.taskId = taskId;
  if (worktree) context.worktree = worktree;
  return Object.keys(context).length > 0 ? context : undefined;
}

/** Infer swarm metadata from pi-swarm-suite worker session layout and header cwd. */
export function inferSwarmContextFromSession(
  filePath: string,
  sessionCwd?: string,
): SwarmContext | undefined {
  const parts = filePath.split(/[\\/]+/);
  let team: string | undefined;
  let taskId: string | undefined;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] === "swarm" && parts[i + 1] === "teams" && parts[i + 3] === "sessions") {
      team = parts[i + 2] || undefined;
      taskId = parts[i + 4] || undefined;
      break;
    }
  }

  let agent: string | undefined;
  let worktree: string | undefined;
  if (sessionCwd) {
    const cwdParts = sessionCwd.split(/[\\/]+/);
    const wtIdx = cwdParts.lastIndexOf("worktrees");
    if (wtIdx >= 1 && cwdParts[wtIdx - 1] === "swarm") {
      agent = cwdParts[wtIdx + 1] || undefined;
      worktree = sessionCwd;
    }
  }

  const context: SwarmContext = {};
  if (agent) context.agent = agent;
  if (team) context.team = team;
  if (taskId) context.taskId = taskId;
  if (worktree) context.worktree = worktree;
  return Object.keys(context).length > 0 ? context : undefined;
}

export function makeEntry(
  type: SignalType,
  sessionId: string,
  signatureInput: string,
  detail: Record<string, unknown>,
  opts: { entryRef?: string | null; taskRef?: string | null; ts?: string; swarm?: SwarmContext } = {},
): SignalEntry {
  const entry: SignalEntry = {
    ts: opts.ts ?? new Date().toISOString(),
    type,
    session_id: sessionId,
    entry_ref: opts.entryRef ?? null,
    task_ref: opts.taskRef ?? null,
    signature: hashSignature(signatureInput),
    detail,
  };
  const swarm = opts.swarm ?? readSwarmContext();
  if (swarm) {
    entry.swarm = swarm;
  }
  return entry;
}

export function classifyToolEnd(
  event: { toolName: string; isError: boolean; result?: { content?: Array<{ type: string; text?: string }> } },
  sessionId: string,
): SignalEntry | null {
  const text = (event.result?.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n");

  if (event.isError) {
    return makeEntry(
      "tool_error",
      sessionId,
      `tool_error:${event.toolName}:${text.slice(0, 200)}`,
      { toolName: event.toolName, errorPreview: text.slice(0, 200) },
      { entryRef: null },
    );
  }
  const m = FAILED_CHECK_RE.exec(text);
  if (m && (event.toolName === "bash" || event.toolName === "edit")) {
    return makeEntry(
      "failed_check",
      sessionId,
      `failed_check:${event.toolName}:${m[0]}`,
      { toolName: event.toolName, match: m[0] },
    );
  }
  return null;
}

export class ReworkTracker {
  private seen = new Map<string, number>();
  observe(toolName: string, argsKey: string, sessionId: string): SignalEntry | null {
    const key = `${toolName}:${argsKey}`;
    const n = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, n);
    if (n !== 2) return null;
    return makeEntry("rework", sessionId, `rework:${key}`, { toolName, count: 2 });
  }
}

export function validateEntry(line: string): { ok: boolean; error?: string } {
  let e: unknown;
  try {
    e = JSON.parse(line);
  } catch {
    return { ok: false, error: "not JSON" };
  }
  const o = e as Record<string, unknown>;
  if (typeof o.ts !== "string" || Number.isNaN(Date.parse(o.ts))) return { ok: false, error: "bad ts" };
  if (typeof o.type !== "string" || !SIGNAL_TYPES.includes(o.type as SignalType)) return { ok: false, error: "bad type" };
  if (typeof o.session_id !== "string" || !o.session_id) return { ok: false, error: "bad session_id" };
  if (!("entry_ref" in o) || !("task_ref" in o)) return { ok: false, error: "missing entry_ref/task_ref" };
  if (typeof o.signature !== "string" || !/^[0-9a-f]{8}$/.test(o.signature)) return { ok: false, error: "bad signature" };
  if (typeof o.detail !== "object" || o.detail === null) return { ok: false, error: "bad detail" };
  if ("swarm" in o && o.swarm !== undefined) {
    if (typeof o.swarm !== "object" || o.swarm === null || Array.isArray(o.swarm)) {
      return { ok: false, error: "bad swarm" };
    }
    const sw = o.swarm as Record<string, unknown>;
    for (const key of ["agent", "team", "taskId", "worktree"]) {
      if (key in sw && sw[key] !== undefined && typeof sw[key] !== "string") {
        return { ok: false, error: `bad swarm.${key}` };
      }
    }
  }
  return { ok: true };
}
