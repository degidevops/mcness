import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateTriggers,
  summarizeTriggerReasons,
  DEFAULT_MIN_GAP_MINUTES,
  type SessionTriggerState,
} from "../trigger-eval.ts";

test("trigger-eval: no pending turns never triggers a cycle", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const res = evaluateTriggers({ s1: { pendingTurns: 0, lastActivityTs: "2026-12-25T10:00:00Z" } }, null, now);
  assert.equal(res.due, false);
  assert.deepEqual(res.reasons, []);
});

test("trigger-eval: turns threshold triggers with recent activity", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const sessions: Record<string, SessionTriggerState> = {
    s1: { pendingTurns: 12, lastActivityTs: "2026-12-25T11:59:00Z" },
    s2: { pendingTurns: 8, lastActivityTs: "2026-12-25T11:58:00Z" },
  };
  const res = evaluateTriggers(sessions, null, now);
  assert.equal(res.due, true);
  assert.deepEqual(res.reasons, ["turns:20"]);
});

test("trigger-eval: idle trigger fires only when pending activity is older than idle window", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const fresh = evaluateTriggers(
    { s1: { pendingTurns: 1, lastActivityTs: "2026-12-25T11:55:00Z" } },
    null,
    now,
  );
  assert.equal(fresh.due, false);

  const idle = evaluateTriggers(
    { s1: { pendingTurns: 3, lastActivityTs: "2026-12-25T11:40:00Z" } },
    null,
    now,
  );
  assert.equal(idle.due, true);
  assert.deepEqual(idle.reasons, ["idle:s1:3"]);
});

test("trigger-eval: min-gap anti-storm window suppresses all triggers", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const gap = DEFAULT_MIN_GAP_MINUTES * 60 * 1000;
  const sessions = { s1: { pendingTurns: 25, lastActivityTs: "2026-12-25T11:00:00Z" } };

  assert.equal(DEFAULT_MIN_GAP_MINUTES, 10);
  assert.equal(evaluateTriggers({}, null, now).due, false);
  assert.equal(evaluateTriggers(sessions, new Date(now - 5 * 60 * 1000).toISOString(), now).due, false);
  const afterGap = evaluateTriggers(sessions, new Date(now - (gap + 60_000)).toISOString(), now);
  assert.equal(afterGap.due, true);
  assert.ok(afterGap.reasons.includes("turns:25"));
});

test("trigger-eval: backlog trigger fires after min-gap without pending turns", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const gap = DEFAULT_MIN_GAP_MINUTES * 60 * 1000;

  const blocked = evaluateTriggers({}, new Date(now - 5 * 60 * 1000).toISOString(), now, { backlogCount: 42 });
  assert.equal(blocked.due, false);

  const due = evaluateTriggers({}, new Date(now - (gap + 60_000)).toISOString(), now, { backlogCount: 42 });
  assert.equal(due.due, true);
  assert.ok(due.reasons.includes("backlog:42"));

  const none = evaluateTriggers({}, new Date(now - (gap + 60_000)).toISOString(), now);
  assert.equal(none.due, false);
});

test("trigger-eval: trigger reasons stay compact in logs", () => {
  const reasons = Array.from({ length: 7 }, (_, i) => `reason-${i}`);
  assert.equal(summarizeTriggerReasons(reasons), "reason-0, reason-1, reason-2, reason-3, reason-4 (+2 more)");
});

test("trigger-eval: fallback trigger fires after fallback interval with pending activity", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const recentActivity = { s1: { pendingTurns: 2, lastActivityTs: "2026-12-25T11:59:00Z" } };
  const lastCycle = new Date(now - 7 * 60 * 60 * 1000).toISOString();

  const res = evaluateTriggers(recentActivity, lastCycle, now);
  assert.equal(res.due, true);
  assert.ok(res.reasons.some((r) => r.startsWith("fallback:")));

  const noPending = evaluateTriggers({ s1: { pendingTurns: 0 } }, lastCycle, now);
  assert.equal(noPending.due, false);
});
