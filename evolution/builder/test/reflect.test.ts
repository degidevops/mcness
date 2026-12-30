/**
 * Tests for out-of-band Session Reflector (L3)
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  extractSessionId,
  parseSessionJsonl,
  detectCapabilityDenial,
  detectImplicitCorrection,
  turnsToSignals,
  type ExtractedTurn,
} from "../reflect-core.ts";
import {
  reflectSessionFile,
  runReflection,
  resetPendingTurns,
  loadReflectState,
  type ReflectCursor,
} from "../reflect.ts";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("reflect-core: parseSessionJsonl correctly parses assistant, user, and toolResult messages", () => {
  const sampleJsonl = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "01a2bbc5-session-123",
      timestamp: "2026-12-28T09:59:00.000Z",
    }),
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
            id: "call_1",
            name: "bash",
            arguments: { command: "npm test" },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "m3",
      timestamp: "2026-12-28T10:00:06.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "bash",
        content: [{ type: "text", text: "Command exited with code 1" }],
        isError: true,
      },
    }),
  ].join("\n") + "\n";

  assert.equal(extractSessionId(sampleJsonl), "01a2bbc5-session-123");
  const turns = parseSessionJsonl(sampleJsonl);
  assert.equal(turns.length, 3);
  assert.equal(turns[0].role, "user");
  assert.equal(turns[0].text, "Jalankan npm test");
  assert.equal(turns[1].role, "assistant");
  assert.equal(turns[1].toolCalls?.length, 1);
  assert.equal(turns[1].toolCalls?.[0].name, "bash");
  assert.equal(turns[1].toolCalls?.[0].id, "call_1");
  assert.equal(turns[2].role, "tool");
  assert.equal(turns[2].toolName, "bash");
  assert.equal(turns[2].isError, true);
  assert.match(turns[2].text, /exited with code 1/);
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
    reworkCounts: new Map(),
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

test("reflect-core: turnsToSignals generates capability denial + implicit correction entries", () => {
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

test("reflect-core: toolResult errors and explicit corrections emit schema signals", () => {
  const turns: ExtractedTurn[] = [
    {
      id: "a1",
      timestamp: "2026-12-28T10:10:00.000Z",
      role: "assistant",
      text: "",
      toolCalls: [{ id: "call_9", name: "bash", args: { command: "npm test" } }],
    },
    {
      id: "t1",
      timestamp: "2026-12-28T10:10:01.000Z",
      role: "tool",
      text: "Command exited with code 1",
      toolCallId: "call_9",
      toolName: "bash",
      isError: true,
    },
    {
      id: "u1",
      timestamp: "2026-12-28T10:10:05.000Z",
      role: "user",
      text: "bukan itu yang saya maksud",
    },
  ];

  const { signals } = turnsToSignals(turns, "sess-1");
  const types = signals.map((s) => s.type);
  assert.deepEqual(types, ["tool_error", "user_correction"]);
  assert.equal(signals[0].session_id, "sess-1");
  assert.equal(signals[0].detail.toolName, "bash");
  assert.match(String(signals[0].detail.errorPreview), /exited with code 1/);
  assert.equal(signals[1].detail.anomaly, "explicit_correction");
  assert.ok((signals[1].detail.preview as string).includes("bukan itu"));
});

test("reflect: reflectSessionFile is byte-safe, idempotent, and buffers partial lines", () => {
  const tmpFile = join(tmpdir(), `reflect-test-${Date.now()}.jsonl`);
  const header = JSON.stringify({
    type: "session",
    id: "sess-utf8",
    timestamp: "2026-12-28T10:19:00.000Z",
  }) + "\n";
  const line = JSON.stringify({
    type: "message",
    id: "t1",
    timestamp: "2026-12-28T10:20:00.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "tidak memiliki akses terminal — ✓" }],
    },
  });
  const partial = line.slice(0, 25);

  writeFileSync(tmpFile, header + partial, "utf-8");

  try {
    const run0 = reflectSessionFile(tmpFile, { offset: 0 });
    assert.equal(run0.signals.length, 0, "partial trailing line must not be parsed");
    assert.equal(run0.newCursor.offset, Buffer.byteLength(header, "utf-8"));

    appendFileSync(tmpFile, line.slice(25) + "\n", "utf-8");
    const run1 = reflectSessionFile(tmpFile, run0.newCursor);
    assert.equal(run1.signals.length, 1);
    assert.equal(run1.signals[0].session_id, "sess-utf8");
    assert.equal(run1.newCursor.sessionId, "sess-utf8");
    assert.ok(run1.newCursor.offset > 0);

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

test("reflect: rework detection persists across incremental scans and pending turns accumulate", () => {
  const tmpFile = join(tmpdir(), `reflect-rework-${Date.now()}.jsonl`);
  const header = JSON.stringify({ type: "session", id: "sess-rework", timestamp: "2026-12-28T10:19:00.000Z" }) + "\n";
  const message = (id: string) => JSON.stringify({
    type: "message",
    id,
    timestamp: "2026-12-28T10:20:00.000Z",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: `call-${id}`, name: "edit", arguments: { path: "a.ts" } }],
    },
  }) + "\n";

  writeFileSync(tmpFile, header + message("m1"), "utf-8");
  try {
    const run1 = reflectSessionFile(tmpFile, { offset: 0 });
    assert.equal(run1.signals.length, 0);
    assert.equal(run1.newCursor.pendingTurns, 1);
    assert.ok(run1.newCursor.reworkSeen && Object.keys(run1.newCursor.reworkSeen).length === 1);

    appendFileSync(tmpFile, message("m2"), "utf-8");
    const run2 = reflectSessionFile(tmpFile, run1.newCursor);
    assert.equal(run2.signals.length, 1);
    assert.equal(run2.signals[0].type, "rework");
    assert.equal(run2.newCursor.pendingTurns, 2);
  } finally {
    try {
      unlinkSync(tmpFile);
    } catch {
      // Cleanup
    }
  }
});

test("reflect: runReflection scans pi-swarm-suite team sessions with swarm context", () => {
  const tmp = mkdtempSync(join(tmpdir(), "reflect-swarm-"));
  const sessionsDir = join(tmp, "global-sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const teamsDir = join(tmp, ".pi", "swarm", "teams");
  const taskDir = join(teamsDir, "audit-team", "sessions", "7");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(
    join(taskDir, "session.jsonl"),
    JSON.stringify({
      type: "session",
      id: "sess-swarm",
      timestamp: "2026-12-28T10:00:00.000Z",
      cwd: "/repo/.pi/swarm/worktrees/reviewer",
    }) + "\n" +
      JSON.stringify({
        type: "message",
        id: "m1",
        timestamp: "2026-12-28T10:00:01.000Z",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "npm test" } }],
        },
      }) + "\n" +
      JSON.stringify({
        type: "message",
        id: "m2",
        timestamp: "2026-12-28T10:00:02.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "bash",
          isError: true,
          content: [{ type: "text", text: "Command exited with code 1" }],
        },
      }) + "\n",
    "utf-8",
  );
  const ledgerPath = join(tmp, "signals.jsonl");
  const statePath = join(tmp, "reflect-state.json");

  const res = runReflection({ sessionsDir, swarmTeamsDir: teamsDir, ledgerPath, statePath });
  assert.equal(res.scannedFiles, 1);
  assert.equal(res.signalsEmitted, 1);
  const entry = JSON.parse(readFileSync(ledgerPath, "utf-8").trim()) as {
    swarm?: { agent?: string; team?: string; taskId?: string; worktree?: string };
  };
  assert.deepEqual(entry.swarm, {
    agent: "reviewer",
    team: "audit-team",
    taskId: "7",
    worktree: "/repo/.pi/swarm/worktrees/reviewer",
  });
  const cursor = Object.values(loadReflectState(statePath).sessions)[0];
  assert.equal(cursor.swarm?.team, "audit-team");
  assert.equal(cursor.sessionCwd, "/repo/.pi/swarm/worktrees/reviewer");
});

test("reflect: runReflection writes ledger once, persists state, and resetPendingTurns clears triggers", () => {
  const tmp = mkdtempSync(join(tmpdir(), "reflect-run-"));
  const sessionsDir = join(tmp, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const file = join(sessionsDir, "s1.jsonl");
  writeFileSync(
    file,
    JSON.stringify({ type: "session", id: "s1", timestamp: "2026-12-28T10:00:00.000Z" }) + "\n" +
      JSON.stringify({
        type: "message",
        id: "m1",
        timestamp: "2026-12-28T10:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "tidak memiliki akses terminal" }] },
      }) + "\n",
    "utf-8",
  );
  const ledgerPath = join(tmp, "signals.jsonl");
  const statePath = join(tmp, "reflect-state.json");

  const r1 = runReflection({ sessionsDir, ledgerPath, statePath });
  assert.equal(r1.scannedFiles, 1);
  assert.equal(r1.signalsEmitted, 1);
  assert.equal(r1.assistantTurns, 1);
  const state = loadReflectState(statePath);
  const cursor = Object.values(state.sessions)[0];
  assert.equal(cursor.pendingTurns, 1);

  const r2 = runReflection({ sessionsDir, ledgerPath, statePath });
  assert.equal(r2.signalsEmitted, 0);
  assert.equal(readFileSync(ledgerPath, "utf-8").trim().split("\n").length, 1);

  resetPendingTurns(statePath);
  const after = Object.values(loadReflectState(statePath).sessions)[0];
  assert.equal(after.pendingTurns, 0);
});
