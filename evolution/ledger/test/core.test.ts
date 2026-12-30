import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ReworkTracker,
  classifyToolEnd,
  makeEntry,
  validateEntry,
  CORRECTION_RE,
  FAILED_CHECK_RE,
  DEFAULTS,
  readSwarmContext,
  inferSwarmContextFromSession,
} from "../core.ts";

const SID = "test-session";

test("schema: valid entries pass validateEntry", () => {
  const e = makeEntry("tool_error", SID, "tool_error:bash:x", { toolName: "bash", errorPreview: "x" });
  assert.equal(validateEntry(JSON.stringify(e)).ok, true);

  const eSwarm = makeEntry("tool_error", SID, "tool_error:bash:x", { toolName: "bash" }, {
    swarm: { agent: "researcher", team: "audit-team", taskId: "task-1", worktree: "/tmp/wt1" },
  });
  assert.equal(validateEntry(JSON.stringify(eSwarm)).ok, true);
  assert.equal(eSwarm.swarm?.agent, "researcher");
  assert.equal(eSwarm.swarm?.team, "audit-team");
});

test("schema: entries with invalid swarm payload are rejected", () => {
  const badSwarmType = { ...makeEntry("tool_error", SID, "a", {}), swarm: "not-an-object" };
  assert.equal(validateEntry(JSON.stringify(badSwarmType)).ok, false);

  const badSwarmField = { ...makeEntry("tool_error", SID, "a", {}), swarm: { agent: 123 } };
  assert.equal(validateEntry(JSON.stringify(badSwarmField)).ok, false);
});

test("schema: malformed lines are rejected", () => {
  assert.equal(validateEntry("not json").ok, false);
  assert.equal(validateEntry(JSON.stringify({ ...makeEntry("tool_error", SID, "a", {}), type: "nope" })).ok, false);
  assert.equal(validateEntry(JSON.stringify({ ...makeEntry("tool_error", SID, "a", {}), ts: "yesterday" })).ok, false);
  assert.equal(validateEntry(JSON.stringify({ ...makeEntry("tool_error", SID, "a", {}), signature: "zz" })).ok, false);
});

test("fidelity: N tool_error events produce exactly N entries", () => {
  const events = Array.from({ length: 7 }, (_, i) => ({
    toolName: "bash",
    isError: true,
    result: { content: [{ type: "text", text: `boom ${i}` }] },
  }));
  const entries = events.map((e) => classifyToolEnd(e, SID)).filter(Boolean);
  assert.equal(entries.length, 7);
  for (const e of entries) assert.equal(validateEntry(JSON.stringify(e!)).ok, true);
});

test("classify: success results are not recorded", () => {
  assert.equal(classifyToolEnd({ toolName: "bash", isError: false, result: { content: [{ type: "text", text: "ok" }] } }, SID), null);
});

test("classify: failed_check heuristic fires on failure text, not on success", () => {
  const fail = classifyToolEnd({ toolName: "bash", isError: false, result: { content: [{ type: "text", text: "3 tests failed" }] } }, SID);
  assert.equal(fail?.type, "failed_check");
  const ok = classifyToolEnd({ toolName: "bash", isError: false, result: { content: [{ type: "text", text: "3 tests passed" }] } }, SID);
  assert.equal(ok, null);
  assert.ok(FAILED_CHECK_RE.test("npm ERR! code E404"));
  assert.equal(FAILED_CHECK_RE.test("fail 0"), false);
  assert.equal(FAILED_CHECK_RE.test("0 failed"), false);
  assert.equal(FAILED_CHECK_RE.test("3 tests passed"), false);
  assert.ok(FAILED_CHECK_RE.test("FAIL src/a.test.ts"));
});

test("correction heuristic fires on common correction phrasings", () => {
  assert.ok(CORRECTION_RE.test("that's wrong, I meant the other file"));
  assert.ok(CORRECTION_RE.test("bukan itu yang saya maksud"));
  assert.ok(CORRECTION_RE.test("salah, gunakan npm test"));
  assert.equal(CORRECTION_RE.test("tolong lanjutkan"), false);
});

test("rework: emits only on the second occurrence of a signature", () => {
  const rt = new ReworkTracker();
  assert.equal(rt.observe("bash", "abc", SID), null);
  const second = rt.observe("bash", "abc", SID);
  assert.equal(second?.type, "rework");
  assert.equal(rt.observe("bash", "abc", SID), null);
  assert.equal(rt.observe("bash", "xyz", SID), null);
});

test("defaults match SPEC.md §4.1 approved values", () => {
  assert.equal(DEFAULTS.idleMinutes, 15);
  assert.equal(DEFAULTS.turnThreshold, 20);
  assert.equal(DEFAULTS.fallbackHours, 6);
});

test("swarm context reads pi-swarm-suite env and infers worker session layout", () => {
  const ctx = readSwarmContext(
    {
      PI_SWARM_MATE: "researcher",
      PI_SWARM_TEAM_DIR: "/repo/.pi/swarm/teams/audit",
      PI_SWARM_TASK_ID: "42",
    },
    "/repo/.pi/swarm/worktrees/researcher",
  );
  assert.deepEqual(ctx, {
    agent: "researcher",
    team: "audit",
    taskId: "42",
    worktree: "/repo/.pi/swarm/worktrees/researcher",
  });
  assert.equal(readSwarmContext({}, "/repo"), undefined);

  const inferred = inferSwarmContextFromSession(
    "/repo/.pi/swarm/teams/audit/sessions/42/session.jsonl",
    "/repo/.pi/swarm/worktrees/reviewer",
  );
  assert.deepEqual(inferred, {
    agent: "reviewer",
    team: "audit",
    taskId: "42",
    worktree: "/repo/.pi/swarm/worktrees/reviewer",
  });
  assert.equal(inferSwarmContextFromSession("/tmp/normal.jsonl", "/repo"), undefined);
});
