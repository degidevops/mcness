#!/usr/bin/env node
/**
 * Evolution watcher daemon (L3, out-of-band).
 *
 * Scans Pi session transcripts via the out-of-band reflector; when pending
 * assistant turns hit idle/turns/fallback triggers, runs one evolution cycle
 * (run-cycle.ts) in THIS out-of-band process, respecting the min-gap, lock
 * files, and constitutional caps enforced inside admit.ts.
 *
 * Usage:
 *   node evolution/builder/watch.ts              # daemon (default)
 *   node evolution/builder/watch.ts --if-due     # single shot: cycle iff due, then exit
 *   node evolution/builder/watch.ts --dry-run    # never apply (passthrough to run-cycle)
 *   node evolution/builder/watch.ts --min-gap 15 # override minutes between cycles
 *
 * Runtime files (gitignored): evolution/builder/watch.lock (watcher pidfile),
 * evolution/builder/cycle.lock (cycle mutex), evolution/builder/watch-state.json
 * (last cycle ts), ~/.mcness/reflect-state.json (cursor + pending turns),
 * evolution/reports/watcher.log.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, watch as fsWatch } from "node:fs";
import { join } from "node:path";
import { runReflection, loadReflectState, resetPendingTurns, getSessionsRoot } from "./reflect.ts";
import {
  evaluateTriggers,
  summarizeTriggerReasons,
  acquireLock,
  releaseLock,
  type WatchState,
} from "./watch-core.ts";
import { loadCaps } from "./enforce/admit.ts";

const ROOT = process.cwd();
const DIR_BUILDER = join(ROOT, "evolution", "builder");
const STATE_PATH = join(DIR_BUILDER, "watch-state.json");
const WATCH_LOCK = join(DIR_BUILDER, "watch.lock");
const CYCLE_LOCK = join(DIR_BUILDER, "cycle.lock");
const LOG_PATH = join(ROOT, "evolution", "reports", "watcher.log");

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const IF_DUE = args.includes("--if-due");
const minGapIdx = args.indexOf("--min-gap");
const MIN_GAP_MS =
  minGapIdx !== -1 && Number.isFinite(Number(args[minGapIdx + 1]))
    ? Number(args[minGapIdx + 1]) * 60 * 1000
    : loadCaps(ROOT).caps.per_cycle.min_gap_minutes * 60 * 1000;

function log(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try {
    mkdirSync(join(ROOT, "evolution", "reports"), { recursive: true });
    appendFileSync(LOG_PATH, line + "\n");
  } catch {
    /* logging must never be fatal */
  }
  if (!IF_DUE) console.log(line);
}

function loadState(): WatchState {
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf-8")) as {
      lastCycleTs?: unknown;
      deferredCount?: unknown;
    };
    if (typeof raw.lastCycleTs === "string" || raw.lastCycleTs === null) {
      const deferredCount =
        typeof raw.deferredCount === "number" && Number.isFinite(raw.deferredCount)
          ? Math.max(0, Math.trunc(raw.deferredCount))
          : raw.lastCycleTs
            ? 1
            : 0;
      return { lastCycleTs: raw.lastCycleTs, deferredCount };
    }
  } catch {
    /* fallthrough → fresh state */
  }
  return { lastCycleTs: null, deferredCount: 0 };
}

function saveState(state: WatchState): void {
  try {
    mkdirSync(DIR_BUILDER, { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify(state) + "\n");
  } catch {
    /* non-fatal */
  }
}

async function runCycle(state: WatchState): Promise<boolean> {
  if (!acquireLock(CYCLE_LOCK)) {
    log("cycle already running elsewhere (cycle.lock held) — skipping");
    return false;
  }
  let fatal = false;
  try {
    log(`evolution cycle starting (${DRY_RUN ? "dry-run" : "apply mode"}, min-gap ${Math.round(MIN_GAP_MS / 60000)}m)`);
    const { runEvolutionCycle } = await import("./run-cycle.ts");
    let liveLogged = false;
    const report = await runEvolutionCycle({
      dryRun: DRY_RUN,
      onLog: (line) => {
        liveLogged = true;
        log(`  · ${line}`);
      },
    });
    const previousDeferred = state.deferredCount ?? 0;
    state.deferredCount = report.status === "failed" ? Math.max(previousDeferred, report.deferred_count) : report.deferred_count;
    log(`cycle done: clusters=${report.clusters_found} qualifying=${report.qualifying_clusters} admitted=${report.admitted_count} applied=${report.applied_count} rejected=${report.rejected_count} skipped=${report.skipped_count} deferred=${report.deferred_count} rollback=${report.rollback_occurred}`);
    if (!liveLogged) {
      for (const n of report.notes) log(`  · ${n}`);
    }
    if (report.fatal) {
      fatal = true;
      log("cycle reported fatal fail-closed error");
    }
  } catch (err) {
    log(`cycle FAILED: ${String(err)}`);
  } finally {
    releaseLock(CYCLE_LOCK);
    resetPendingTurns();
    state.lastCycleTs = new Date().toISOString();
    saveState(state);
  }
  return fatal;
}

async function main(): Promise<void> {
  if (!acquireLock(WATCH_LOCK)) {
    const holder = (() => {
      try { return readFileSync(WATCH_LOCK, "utf-8").trim(); } catch { return "?"; }
    })();
    if (IF_DUE) {
      console.log(`watcher already running (pid ${holder}); --if-due handled by the daemon`);
    } else {
      console.log(`watcher already running (pid ${holder}) — exiting`);
    }
    return;
  }

  const state = loadState();
  saveState(state);
  log(`watcher up (pid ${process.pid}, ${DRY_RUN ? "dry-run" : "apply"}, min-gap ${Math.round(MIN_GAP_MS / 60000)}m)`);

  let scanning = false;
  async function scan(): Promise<void> {
    if (scanning) return;
    scanning = true;
    try {
      try {
        const reflectRes = runReflection();
        if (reflectRes.signalsEmitted > 0) {
          log(`reflected ${reflectRes.signalsEmitted} out-of-band signals from Pi session transcripts`);
        }
      } catch (reflectErr) {
        log(`reflection error (non-fatal): ${String(reflectErr)}`);
      }

      const reflectState = loadReflectState();
      const trigger = evaluateTriggers(reflectState.sessions, state.lastCycleTs, Date.now(), {
        minGapMs: MIN_GAP_MS,
        backlogCount: state.deferredCount ?? 0,
      });
      if (trigger.due) {
        log(`reflection trigger(s): ${summarizeTriggerReasons(trigger.reasons)}`);
        const fatal = await runCycle(state);
        if (fatal) {
          log("watcher stopping after fatal publish failure (fail-closed)");
          releaseLock(WATCH_LOCK);
          process.exit(1);
        }
      } else if (IF_DUE) {
        log("no reflection trigger due — no cycle");
      }
    } catch (err) {
      log(`scan error: ${String(err)}`);
    } finally {
      scanning = false;
    }
  }

  for (const watchRoot of [getSessionsRoot(), join(ROOT, ".pi", "swarm", "teams")]) {
    try {
      if (existsSync(watchRoot)) {
        fsWatch(watchRoot, () => {
          setTimeout(() => void scan(), 500);
        });
      }
    } catch (err) {
      log(`fs.watch unavailable on ${watchRoot} (${String(err)}) — falling back to interval polling`);
    }
  }

  const interval = setInterval(() => void scan(), 5 * 60 * 1000);
  interval.unref?.();

  await scan();

  if (IF_DUE) {
    log("--if-due: completed");
    releaseLock(WATCH_LOCK);
    process.exit(0);
  }

  const shutdown = (): void => {
    log("watcher shutting down");
    releaseLock(WATCH_LOCK);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
