import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readStateSnapshot,
  writeStateSnapshot,
  recoverFromCrashIfNeeded,
} from "../statechart.ts";

test("statechart: default state is IDLE when file does not exist", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mcness-state-"));
  try {
    const state = readStateSnapshot(tmp);
    assert.equal(state.macro_state, "IDLE");
    assert.equal(state.micro_state, "NONE");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("statechart: writes and reads state transitions correctly", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mcness-state-"));
  try {
    writeStateSnapshot(
      {
        macro_state: "PROCESSING_QUEUE",
        micro_state: "SYNTHESIZING",
        current_candidate_id: "cand-test-1",
      },
      tmp
    );

    let state = readStateSnapshot(tmp);
    assert.equal(state.macro_state, "PROCESSING_QUEUE");
    assert.equal(state.micro_state, "SYNTHESIZING");
    assert.equal(state.current_candidate_id, "cand-test-1");

    writeStateSnapshot(
      {
        macro_state: "PROCESSING_QUEUE",
        micro_state: "GATING",
      },
      tmp
    );

    state = readStateSnapshot(tmp);
    assert.equal(state.macro_state, "PROCESSING_QUEUE");
    assert.equal(state.micro_state, "GATING");
    assert.equal(state.current_candidate_id, "cand-test-1");

    writeStateSnapshot({ macro_state: "IDLE" }, tmp);
    state = readStateSnapshot(tmp);
    assert.equal(state.macro_state, "IDLE");
    assert.equal(state.micro_state, "NONE");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("statechart: crash recovery detects dead PID and resets to IDLE with self-healing note", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mcness-state-"));
  try {
    // Write state simulating a crashed process with an impossible/dead PID (e.g. 9999999)
    writeStateSnapshot(
      {
        macro_state: "PROCESSING_QUEUE",
        micro_state: "APPLYING",
        pid: 9999999,
        current_candidate_id: "cand-crashed",
      },
      tmp
    );

    const res = recoverFromCrashIfNeeded(tmp);
    assert.equal(res.recovered, true);
    assert.ok(res.note?.includes("Crash recovery executed"));

    const state = readStateSnapshot(tmp);
    assert.equal(state.macro_state, "IDLE");
    assert.equal(state.micro_state, "NONE");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
