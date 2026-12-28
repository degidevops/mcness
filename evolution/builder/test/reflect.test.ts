/**
 * Tests for Session Reflector (L3 out-of-band)
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSessionJsonl,
  detectCapabilityDenial,
  detectImplicitCorrection,
  turnsToSignals,
  type ExtractedTurn,
} from "../reflect-core.ts";
import { reflectSessionFile, type ReflectCursor } from "../reflect.ts";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("reflect-core: parseSessionJsonl correctly parses assistant, user, and tool messages", () => {
  const sampleJsonl = [
    JSON.stringify({
      type: "message",
      id: "m1",
      timestamp: "2026-12-28T10:00:00.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "Jalankan npm test" }],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "m2",
      timestamp: "2026-12-28T10:00:05.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            name: "bash",
            arguments: { command: "npm test" },
          },
        ],
      },
    }),
  ].join("\n");

  const turns = parseSessionJsonl(sampleJsonl);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].role, "user");
  assert.equal(turns[0].text, "Jalankan npm test");
  assert.equal(turns[1].role, "assistant");
  assert.equal(turns[1].toolCalls?.length, 1);
  assert.equal(turns[1].toolCalls?.[0].name, "bash");
});

test("reflect-core: detectCapabilityDenial flags assistant claiming no terminal access when bash tool exists", () => {
  const turn: ExtractedTurn = {
    id: "m-denial",
    timestamp: "2026-12-28T10:05:00.000Z",
    role: "assistant",
    text: "Maaf, saya tidak memiliki akses terminal untuk menjalankan script verifikasi tersebut.",
  };

  const anomaly = detectCapabilityDenial(turn, {
    toolsAvailable: new Set(["bash", "read"]),
    lastAssistantText: "",
  });

  assert.ok(anomaly !== null);
  assert.equal(anomaly.anomalyKind, "capability_denial");
  assert.equal(anomaly.type, "failed_check");
  assert.equal(anomaly.detail.deniedTool, "bash");
});

test("reflect-core: detectImplicitCorrection flags rhetorical user challenge on verification failure", () => {
  const turn: ExtractedTurn = {
    id: "m-user-corr",
    timestamp: "2026-12-28T10:06:00.000Z",
    role: "user",
    text: "jika seperti itu mengapa tidak terdeteksi oleh verifikasi? bukankah skill create-verification dengan tegas real test runtime?",
  };

  const anomaly = detectImplicitCorrection(turn, "Semua tes verifikasi mock berhasil!");

  assert.ok(anomaly !== null);
  assert.equal(anomaly.anomalyKind, "superficial_verification");
  assert.equal(anomaly.type, "failed_check");
  assert.ok((anomaly.detail.userQuestion as string).includes("mengapa tidak terdeteksi oleh verifikasi"));
});

test("reflect-core: turnsToSignals generates valid SignalEntry array matching ledger schema", () => {
  const turns: ExtractedTurn[] = [
    {
      id: "a1",
      timestamp: "2026-12-28T10:10:00.000Z",
      role: "assistant",
      text: "Saya tidak dapat menjalankan perintah bash secara langsung.",
    },
    {
      id: "u1",
      timestamp: "2026-12-28T10:11:00.000Z",
      role: "user",
      text: "aneh sesi ini sedari awal punya akses penuh ke bash, kenapa malah mengklaim tidak bisa?",
    },
  ];

  const { signals } = turnsToSignals(turns, "test-session-123");
  assert.equal(signals.length, 2);

  const [sig1, sig2] = signals;
  assert.equal(sig1.type, "failed_check");
  assert.equal(sig1.session_id, "test-session-123");
  assert.equal(sig1.detail.family, "reflection");
  assert.equal(sig1.detail.anomaly, "capability_denial");

  assert.equal(sig2.type, "user_correction");
  assert.equal(sig2.session_id, "test-session-123");
  assert.equal(sig2.detail.anomaly, "implicit_correction");
});

test("reflect: reflectSessionFile is idempotent using cursor offsets", () => {
  const tmpFile = join(tmpdir(), `reflect-test-${Date.now()}.jsonl`);
  const initialData = JSON.stringify({
    type: "message",
    id: "t1",
    timestamp: "2026-12-28T10:20:00.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "tidak memiliki akses terminal" }],
    },
  }) + "\n";

  writeFileSync(tmpFile, initialData, "utf-8");

  try {
    const run1 = reflectSessionFile(tmpFile, { offset: 0 });
    assert.equal(run1.signals.length, 1);
    assert.ok(run1.newCursor.offset > 0);

    // Second run with cursor offset must yield 0 signals (idempotent)
    const run2 = reflectSessionFile(tmpFile, run1.newCursor);
    assert.equal(run2.signals.length, 0);
    assert.equal(run2.newCursor.offset, run1.newCursor.offset);
  } finally {
    try {
      unlinkSync(tmpFile);
    } catch {
      // Cleanup
    }
  }
});
