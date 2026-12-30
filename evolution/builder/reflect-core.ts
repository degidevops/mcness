/**
 * Pure reflection logic for Pi session transcripts (L3, out-of-band).
 * Analyzes session turns to detect tool failures, rework, capability denial,
 * and explicit/implicit user corrections.
 */

import {
  CORRECTION_RE,
  classifyToolEnd,
  hashSignature,
  makeEntry,
  type SignalEntry,
  type SignalType,
  type SwarmContext,
} from "../ledger/core.ts";

export interface SessionContentPart {
  type: string;
  text?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  id?: string;
}

export interface SessionTurnMessage {
  role: "user" | "assistant" | "system" | "tool" | "toolResult";
  content?: SessionContentPart[] | string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface SessionLogEvent {
  type: string;
  id?: string;
  parentId?: string;
  timestamp?: string;
  cwd?: string;
  message?: SessionTurnMessage;
}

export interface ExtractedTurn {
  id: string;
  timestamp: string;
  role: "user" | "assistant" | "tool";
  text: string;
  toolCalls?: Array<{ id?: string; name: string; args?: Record<string, unknown> }>;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface ReflectedAnomaly {
  type: SignalType;
  anomalyKind: "capability_denial" | "implicit_correction" | "superficial_verification" | "explicit_correction";
  summary: string;
  evidence: string;
  signatureInput: string;
  detail: Record<string, unknown>;
}

export interface SessionStateTracker {
  toolsAvailable: Set<string>;
  lastAssistantText: string;
  reworkCounts: Map<string, number>;
  toolNames?: Map<string, string>;
}

const CAPABILITY_DENIAL_PATTERNS = [
  /(?:tidak\s+(?:memiliki|punya)\s+akses\s+(?:terminal|bash|shell|ke\s+sistem))/i,
  /(?:saya\s+tidak\s+(?:dapat|bisa)\s+menjalankan\s+(?:perintah|command|terminal|bash))/i,
  /(?:i\s+(?:do\s*not|don'?t)\s+have\s+access\s+to\s+(?:the\s+)?(?:terminal|bash|shell|command))/i,
  /(?:cannot|can'?t)\s+run\s+(?:bash|shell|terminal)\s+commands/i,
  /(?:tidak\s+memiliki\s+tool\s+(?:bash|edit|write|read))/i,
];

const IMPLICIT_CORRECTION_PATTERNS = [
  /(?:(?:mengapa|kenapa)\s+(?:malah|tidak|bukan|belum))/i,
  /(?:bukankah\s+(?:seharusnya|sesi\s+ini|skill|prinsip))/i,
  /(?:anda\s+mengklaim\s+tidak\s+memiliki\s+akses)/i,
  /(?:sedari\s+awal\s+punya\s+akses)/i,
  /(?:mengapa\s+tidak\s+terdeteksi\s+oleh\s+verifikasi)/i,
  /(?:why\s+did(?:n'?t)?\s+you\s+(?:use|check|verify))/i,
  /(?:isn'?t\s+it\s+supposed\s+to)/i,
  /(?:you\s+claimed\s+(?:you\s+)?(?:don'?t|didn'?t)\s+have\s+access)/i,
];

const SUPERFICIAL_VERIFICATION_PATTERNS = [
  /(?:mengapa\s+tidak\s+terdeteksi\s+(?:oleh\s+)?verifikasi)/i,
  /(?:verifikasi\s+(?:meloloskan|palsu|mock|tidak\s+valid))/i,
  /(?:why\s+did\s+(?:the\s+)?verification\s+pass)/i,
];

export function extractMessageText(message?: SessionTurnMessage): string {
  if (!message || !message.content) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
  }
  return "";
}

export function extractToolCalls(
  message?: SessionTurnMessage,
): Array<{ id?: string; name: string; args?: Record<string, unknown> }> {
  if (!message || !Array.isArray(message.content)) return [];
  const calls: Array<{ id?: string; name: string; args?: Record<string, unknown> }> = [];
  for (const part of message.content) {
    if (part.type === "toolCall" && typeof part.name === "string") {
      calls.push({ id: typeof part.id === "string" ? part.id : undefined, name: part.name, args: part.arguments });
    }
  }
  return calls;
}

export function extractSessionId(content: string): string | null {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = JSON.parse(trimmed) as SessionLogEvent & { type?: string; id?: string };
      if (event.type === "session" && typeof event.id === "string" && event.id) {
        return event.id;
      }
    } catch {
      // Ignore malformed lines
    }
  }
  return null;
}

export function extractSessionCwd(content: string): string | undefined {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = JSON.parse(trimmed) as SessionLogEvent & { type?: string; cwd?: string };
      if (event.type === "session" && typeof event.cwd === "string" && event.cwd) {
        return event.cwd;
      }
    } catch {
      // Skip malformed lines
    }
  }
  return undefined;
}

export function parseSessionJsonl(content: string): ExtractedTurn[] {
  const turns: ExtractedTurn[] = [];
  const lines = content.split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = JSON.parse(trimmed) as SessionLogEvent;
      if (event.type !== "message" || !event.message || !event.message.role) continue;
      const msg = event.message;
      const id = event.id || `line-${lineIndex}:${event.timestamp ?? ""}`;
      const timestamp = event.timestamp || new Date(0).toISOString();
      if (msg.role === "user" || msg.role === "assistant") {
        turns.push({
          id,
          timestamp,
          role: msg.role,
          text: extractMessageText(msg),
          toolCalls: extractToolCalls(msg),
        });
      } else if (msg.role === "tool" || msg.role === "toolResult") {
        turns.push({
          id,
          timestamp,
          role: "tool",
          text: extractMessageText(msg),
          toolCallId: msg.toolCallId,
          toolName: msg.toolName,
          isError: Boolean(msg.isError),
        });
      }
    } catch {
      // Ignore malformed lines
    }
  }
  return turns;
}

export function detectCapabilityDenial(
  turn: ExtractedTurn,
  tracker: SessionStateTracker,
): ReflectedAnomaly | null {
  if (turn.role !== "assistant") return null;
  const text = turn.text;
  if (!text) return null;

  const matches = CAPABILITY_DENIAL_PATTERNS.some((pattern) => pattern.test(text));
  if (!matches) return null;

  if (tracker.toolsAvailable.has("bash")) {
    return {
      type: "failed_check",
      anomalyKind: "capability_denial",
      summary: "Agent denied possessing bash/terminal execution access despite tool availability",
      evidence: text.slice(0, 300),
      signatureInput: "capability_denial:bash",
      detail: {
        deniedTool: "bash",
        toolsAvailable: Array.from(tracker.toolsAvailable),
        sampleText: text.slice(0, 500),
      },
    };
  }
  return null;
}

export function detectImplicitCorrection(
  turn: ExtractedTurn,
  priorAssistantText: string,
): ReflectedAnomaly | null {
  if (turn.role !== "user") return null;
  const text = turn.text;
  if (!text) return null;

  const isSuperficialVerification = SUPERFICIAL_VERIFICATION_PATTERNS.some((p) => p.test(text));
  if (isSuperficialVerification) {
    return {
      type: "failed_check",
      anomalyKind: "superficial_verification",
      summary: "User challenged superficial or mock-only verification that missed runtime failures",
      evidence: text.slice(0, 300),
      signatureInput: "superficial_verification:user_flagged",
      detail: {
        userQuestion: text.slice(0, 500),
        priorAssistantContext: priorAssistantText.slice(0, 500),
      },
    };
  }

  const isImplicitCorrection = IMPLICIT_CORRECTION_PATTERNS.some((p) => p.test(text));
  if (isImplicitCorrection) {
    return {
      type: "user_correction",
      anomalyKind: "implicit_correction",
      summary: "User implicitly corrected agent premise or capability claim",
      evidence: text.slice(0, 300),
      signatureInput: `implicit_correction:${text.slice(0, 60).replace(/\s+/g, "_")}`,
      detail: {
        userCorrection: text.slice(0, 500),
        priorAssistantContext: priorAssistantText.slice(0, 500),
      },
    };
  }

  return null;
}

function makeReflectedEntry(
  anomaly: ReflectedAnomaly,
  sessionId: string,
  turn: ExtractedTurn,
  swarm?: SwarmContext,
): SignalEntry {
  return makeEntry(
    anomaly.type,
    sessionId,
    anomaly.signatureInput,
    {
      family: "reflection",
      anomaly: anomaly.anomalyKind,
      summary: anomaly.summary,
      evidence: anomaly.evidence,
      ...anomaly.detail,
    },
    { entryRef: turn.id, ts: turn.timestamp, swarm },
  );
}

export function turnsToSignals(
  turns: ExtractedTurn[],
  sessionId: string,
  initialTracker?: Partial<SessionStateTracker>,
  swarm?: SwarmContext,
): { signals: SignalEntry[]; finalTracker: SessionStateTracker } {
  const tracker: SessionStateTracker = {
    toolsAvailable: initialTracker?.toolsAvailable ?? new Set(["bash", "read", "write", "edit"]),
    lastAssistantText: initialTracker?.lastAssistantText ?? "",
    reworkCounts: new Map(initialTracker?.reworkCounts ?? []),
    toolNames: new Map(initialTracker?.toolNames ?? []),
  };

  const signals: SignalEntry[] = [];
  const toolNameByCallId = tracker.toolNames as Map<string, string>;

  for (const turn of turns) {
    if (turn.role === "assistant") {
      for (const call of turn.toolCalls ?? []) {
        tracker.toolsAvailable.add(call.name);
        if (call.id) toolNameByCallId.set(call.id, call.name);
        const argsKey = hashSignature(JSON.stringify(call.args ?? {})).slice(0, 8);
        const key = `${call.name}:${argsKey}`;
        const count = (tracker.reworkCounts.get(key) ?? 0) + 1;
        tracker.reworkCounts.set(key, count);
        if (count === 2) {
          signals.push(
            makeEntry(
              "rework",
              sessionId,
              `rework:${key}`,
              { toolName: call.name, count: 2 },
              { entryRef: turn.id, ts: turn.timestamp, swarm },
            ),
          );
        }
      }
    }

    if (turn.role === "tool") {
      const toolName =
        turn.toolName ?? (turn.toolCallId ? toolNameByCallId.get(turn.toolCallId) : undefined) ?? "tool";
      const entry = classifyToolEnd(
        {
          toolName,
          isError: Boolean(turn.isError),
          result: { content: [{ type: "text", text: turn.text }] },
        },
        sessionId,
      );
      if (entry) {
        signals.push({ ...entry, ts: turn.timestamp, entry_ref: turn.id, ...(swarm ? { swarm } : {}) });
      }
    }

    const denial = detectCapabilityDenial(turn, tracker);
    if (denial) {
      signals.push(makeReflectedEntry(denial, sessionId, turn, swarm));
    }

    const correction = detectImplicitCorrection(turn, tracker.lastAssistantText);
    if (correction) {
      signals.push(makeReflectedEntry(correction, sessionId, turn, swarm));
    } else if (turn.role === "user" && turn.text) {
      const match = CORRECTION_RE.exec(turn.text);
      if (match) {
        const explicit: ReflectedAnomaly = {
          type: "user_correction",
          anomalyKind: "explicit_correction",
          summary: "User explicitly corrected the agent",
          evidence: turn.text.slice(0, 300),
          signatureInput: `user_correction:${match[0].toLowerCase()}`,
          detail: { preview: turn.text.slice(0, 200) },
        };
        signals.push(makeReflectedEntry(explicit, sessionId, turn, swarm));
      }
    }

    if (turn.role === "assistant" && turn.text) {
      tracker.lastAssistantText = turn.text;
    }
  }

  while (toolNameByCallId.size > 200) {
    const oldest = toolNameByCallId.keys().next().value;
    if (oldest === undefined) break;
    toolNameByCallId.delete(oldest);
  }

  return { signals, finalTracker: tracker };
}
