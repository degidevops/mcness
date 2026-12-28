/**
 * Pure reflection logic for Pi session transcripts (L3, out-of-band).
 * Analyzes session turns to detect cognitive failures, capability denial,
 * and implicit user corrections missed by in-band extensions.
 */

import { hashSignature, type SignalEntry, type SignalType } from "../../.pi/extensions/signal-recorder/core.ts";

export interface SessionTurnMessage {
  role: "user" | "assistant" | "system" | "tool";
  content?: Array<{
    type: string;
    text?: string;
    name?: string;
    arguments?: Record<string, unknown>;
  }> | string;
}

export interface SessionLogEvent {
  type: string;
  id?: string;
  parentId?: string;
  timestamp?: string;
  message?: SessionTurnMessage;
}

export interface ExtractedTurn {
  id: string;
  timestamp: string;
  role: "user" | "assistant" | "tool";
  text: string;
  toolCalls?: Array<{ name: string; args?: Record<string, unknown> }>;
}

export interface ReflectedAnomaly {
  type: SignalType;
  anomalyKind: "capability_denial" | "implicit_correction" | "superficial_verification";
  summary: string;
  evidence: string;
  signatureInput: string;
  detail: Record<string, unknown>;
}

export interface SessionStateTracker {
  toolsAvailable: Set<string>;
  lastAssistantText: string;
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

export function extractToolCalls(message?: SessionTurnMessage): Array<{ name: string; args?: Record<string, unknown> }> {
  if (!message || !Array.isArray(message.content)) return [];
  const calls: Array<{ name: string; args?: Record<string, unknown> }> = [];
  for (const part of message.content) {
    if (part.type === "toolCall" && typeof part.name === "string") {
      calls.push({ name: part.name, args: part.arguments });
    }
  }
  return calls;
}

export function parseSessionJsonl(content: string): ExtractedTurn[] {
  const turns: ExtractedTurn[] = [];
  const lines = content.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = JSON.parse(trimmed) as SessionLogEvent;
      if (event.type === "message" && event.message && event.message.role) {
        const role = event.message.role;
        if (role === "user" || role === "assistant" || role === "tool") {
          turns.push({
            id: event.id || Math.random().toString(36).slice(2, 10),
            timestamp: event.timestamp || new Date().toISOString(),
            role,
            text: extractMessageText(event.message),
            toolCalls: extractToolCalls(event.message),
          });
        }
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

export function turnsToSignals(
  turns: ExtractedTurn[],
  sessionId: string,
  initialTracker?: Partial<SessionStateTracker>,
): { signals: SignalEntry[]; finalTracker: SessionStateTracker } {
  const tracker: SessionStateTracker = {
    toolsAvailable: initialTracker?.toolsAvailable ?? new Set(["bash", "read", "write", "edit"]),
    lastAssistantText: initialTracker?.lastAssistantText ?? "",
  };

  const signals: SignalEntry[] = [];

  for (const turn of turns) {
    if (turn.toolCalls && turn.toolCalls.length > 0) {
      for (const call of turn.toolCalls) {
        tracker.toolsAvailable.add(call.name);
      }
    }

    const denial = detectCapabilityDenial(turn, tracker);
    if (denial) {
      signals.push({
        ts: turn.timestamp,
        type: denial.type,
        session_id: sessionId,
        entry_ref: turn.id,
        task_ref: null,
        signature: hashSignature(denial.signatureInput),
        detail: {
          family: "reflection",
          anomaly: denial.anomalyKind,
          summary: denial.summary,
          evidence: denial.evidence,
          ...denial.detail,
        },
      });
    }

    const correction = detectImplicitCorrection(turn, tracker.lastAssistantText);
    if (correction) {
      signals.push({
        ts: turn.timestamp,
        type: correction.type,
        session_id: sessionId,
        entry_ref: turn.id,
        task_ref: null,
        signature: hashSignature(correction.signatureInput),
        detail: {
          family: "reflection",
          anomaly: correction.anomalyKind,
          summary: correction.summary,
          evidence: correction.evidence,
          ...correction.detail,
        },
      });
    }

    if (turn.role === "assistant" && turn.text) {
      tracker.lastAssistantText = turn.text;
    }
  }

  return { signals, finalTracker: tracker };
}
