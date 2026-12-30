import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  evaluateTriggers,
  summarizeTriggerReasons,
  acquireLock,
  releaseLock,
  DEFAULT_MIN_GAP_MINUTES,
  type SessionTriggerState,
} from "../watch-core.ts";

test("watch-core: no pending turns never triggers a cycle", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const res = evaluateTriggers({ s1: { pendingTurns: 0, lastActivityTs: "2026-12-25T10:00:00Z" } }, null, now);
  assert.equal(res.due, false);
  assert.deepEqual(res.reasons, []);
});

test("watch-core: turns threshold triggers with recent activity", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const sessions: Record<string, SessionTriggerState> = {
    s1: { pendingTurns: 12, lastActivityTs: "2026-12-25T11:59:00Z" },
    s2: { pendingTurns: 8, lastActivityTs: "2026-12-25T11:58:00Z" },
  };
  const res = evaluateTriggers(sessions, null, now);
  assert.equal(res.due, true);
  assert.deepEqual(res.reasons, ["turns:20"]);
});

test("watch-core: idle trigger fires only when pending activity is older than idle window", () => {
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

test("watch-core: min-gap anti-storm window suppresses all triggers", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const gap = DEFAULT_MIN_GAP_MINUTES * 60 * 1000;
  const sessions = { s1: { pendingTurns: 25, lastActivityTs: "2026-12-25T11:00:00Z" } };

  assert.equal(DEFAULT_MIN_GAP_MINUTES, 10);
  assert.equal(evaluateTriggers({}, null, now).due, false);
  assert.equal(
    evaluateTriggers(sessions, new Date(now - 5 * 60 * 1000).toISOString(), now).due,
    false,
  );
  const afterGap = evaluateTriggers(sessions, new Date(now - (gap + 60_000)).toISOString(), now);
  assert.equal(afterGap.due, true);
  assert.ok(afterGap.reasons.includes("turns:25"));
});

test("watch-core: backlog trigger fires after min-gap without pending turns", () => {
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

test("watch-core: trigger reasons stay compact in logs", () => {
  const reasons = Array.from({ length: 7 }, (_, i) => `reason-${i}`);
  assert.equal(summarizeTriggerReasons(reasons), "reason-0, reason-1, reason-2, reason-3, reason-4 (+2 more)");
});

test("watch-core: fallback trigger fires after fallback interval with pending activity", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const recentActivity = { s1: { pendingTurns: 2, lastActivityTs: "2026-12-25T11:59:00Z" } };
  const lastCycle = new Date(now - 7 * 60 * 60 * 1000).toISOString();

  const res = evaluateTriggers(recentActivity, lastCycle, now);
  assert.equal(res.due, true);
  assert.ok(res.reasons.some((r) => r.startsWith("fallback:")));

  const noPending = evaluateTriggers({ s1: { pendingTurns: 0 } }, lastCycle, now);
  assert.equal(noPending.due, false);
});

test("watch-core: lock is exclusive, releasable by owner, and stolen from dead pids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watchlock-"));
  const lock = join(dir, "test.lock");

  const dead = await new Promise<number>((resolve) => {
    const c = spawn(process.execPath, ["-e", ""]);
    c.on("exit", () => resolve(c.pid!));
  });

  writeFileSync(lock, String(dead));
  assert.equal(acquireLock(lock), true, "dead-pid lock must be stolen");
  assert.equal(acquireLock(lock), false, "second acquire while held must fail");
  assert.equal(releaseLock(lock, 999999), false, "non-owner release refused");
  assert.equal(existsSync(lock), true);
  assert.equal(releaseLock(lock), true);
  assert.equal(existsSync(lock), false);
});

test("watch-core: releaseLock on a missing lock is a clean no-op", () => {
  const dir = mkdtempSync(join(tmpdir(), "watchlock2-"));
  assert.equal(releaseLock(join(dir, "nope.lock")), false);
});

test("watch daemon: --if-due single shot exits cleanly with no sessions and releases lock", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "watch-cli-"));
  mkdirSync(join(tmp, "evolution", "builder"), { recursive: true });
  mkdirSync(join(tmp, "evolution", "ledger"), { recursive: true });
  const sessionsDir = join(tmp, "sessions");
  mkdirSync(sessionsDir, { recursive: true });

  const res = await new Promise<{ code: number | null }>((resolve) => {
    const c = spawn(process.execPath, [join(process.cwd(), "evolution/builder/watch.ts"), "--if-due", "--dry-run"], {
      cwd: tmp,
      stdio: "ignore",
      env: { ...process.env, MCNESS_SESSIONS_DIR: sessionsDir, MCNESS_HOME: tmp },
    });
    c.on("exit", (code) => resolve({ code }));
  });
  assert.equal(res.code, 0, "--if-due must exit 0 when nothing is due");
  assert.equal(existsSync(join(tmp, "evolution/builder/watch.lock")), false, "watch.lock must be released on exit");
});

test("watch daemon: derives min-gap from constitution caps.yaml", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "watch-caps-"));
  mkdirSync(join(tmp, "evolution", "builder"), { recursive: true });
  mkdirSync(join(tmp, "evolution", "constitution"), { recursive: true });
  mkdirSync(join(tmp, "sessions"), { recursive: true });
  writeFileSync(
    join(tmp, "evolution", "constitution", "caps.yaml"),
    "caps:\n  per_cycle:\n    max_tokens: 500000\n    max_wall_time_minutes: 120\n    max_candidate_patches: 500\n    min_gap_minutes: 2\n  daily:\n    max_cycles: 1000\n  weekly:\n    max_tokens: 10000000\n    max_applied_patches: 1000\n",
  );
  const res = await new Promise<{ code: number | null }>((resolve) => {
    const c = spawn(process.execPath, [join(process.cwd(), "evolution/builder/watch.ts"), "--if-due", "--dry-run"], {
      cwd: tmp,
      stdio: "ignore",
      env: { ...process.env, MCNESS_SESSIONS_DIR: join(tmp, "sessions"), MCNESS_HOME: tmp },
    });
    c.on("exit", (code) => resolve({ code }));
  });
  assert.equal(res.code, 0);
  const log = readFileSync(join(tmp, "evolution", "reports", "watcher.log"), "utf-8");
  assert.match(log, /min-gap 2m/);
});
