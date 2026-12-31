import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import type { EnginePaths } from "./storage.ts";
import { enginePaths, openEngineWriter } from "./storage.ts";
import { ingestLedger } from "./ingest.ts";
import { drainSpool, type SpoolRequest } from "./spool.ts";

export interface DaemonPidFile {
  pid: number;
  startedAt: string;
}

export interface DaemonOptions {
  root?: string;
  paths?: EnginePaths;
  tickMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  once?: boolean;
}

export interface DaemonTickResult {
  stopped: boolean;
  control: SpoolRequest[];
  invalidControl: string[];
  signalsInserted: number;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readPidFile(pidPath: string): DaemonPidFile | null {
  if (!existsSync(pidPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pidPath, "utf8")) as Partial<DaemonPidFile>;
    if (typeof parsed.pid !== "number" || typeof parsed.startedAt !== "string") return null;
    return { pid: parsed.pid, startedAt: parsed.startedAt };
  } catch {
    return null;
  }
}

export function daemonRunning(pidPath: string): DaemonPidFile | null {
  const pid = readPidFile(pidPath);
  if (!pid || !isAlive(pid.pid)) return null;
  return pid;
}

function setMeta(db: SqliteDatabase, key: string, value: string, iso: string): Promise<unknown> {
  return db.run(
    `INSERT INTO mcness_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value,
    iso
  );
}

export async function applyControl(
  db: SqliteDatabase,
  requests: SpoolRequest[],
  now: () => number
): Promise<boolean> {
  let stopped = false;
  const iso = new Date(now()).toISOString();
  for (const request of requests) {
    if (request.action === "stop") {
      stopped = true;
      continue;
    }
    const approvalId = request.payload.approvalId;
    if (typeof approvalId !== "string") continue;
    const status = request.action === "approve" ? "approved" : "rejected";
    const decision = typeof request.payload.decision === "string" ? request.payload.decision : null;
    await db.run(
      `UPDATE mcness_approvals SET status = ?, decided_at = ?, decision = ?
       WHERE id = ? AND status = 'pending'`,
      status,
      iso,
      decision,
      approvalId
    );
  }
  return stopped;
}

export async function runDaemon(options: DaemonOptions = {}): Promise<void> {
  const root = options.root ?? process.cwd();
  const paths = options.paths ?? enginePaths(root);
  const tickMs = options.tickMs ?? 1000;
  const now = options.now ?? Date.now;

  const running = daemonRunning(paths.pidPath);
  if (running && running.pid !== process.pid) {
    throw new Error(`daemon already running (pid ${running.pid})`);
  }

  mkdirSync(dirname(paths.pidPath), { recursive: true });
  mkdirSync(paths.controlDir, { recursive: true });
  writeFileSync(paths.pidPath, JSON.stringify({ pid: process.pid, startedAt: new Date(now()).toISOString() }));

  const engine = await openEngineWriter(paths);
  let ticks = 0;
  let stopped = false;

  const onAbort = (): void => {
    stopped = true;
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await setMeta(engine.db, "daemon:pid", String(process.pid), new Date(now()).toISOString());
    while (!stopped) {
      ticks += 1;
      const iso = new Date(now()).toISOString();
      const drained = drainSpool(paths.controlDir);
      const controlStop = await applyControl(engine.db, drained.requests, now);
      const ingest = await ingestLedger(engine.db, paths.ledgerPath, now);
      await setMeta(engine.db, "daemon:heartbeat", iso, iso);
      await setMeta(engine.db, "daemon:ticks", String(ticks), iso);
      if (controlStop) stopped = true;
      if (options.once) break;
      if (stopped) break;
      await sleep(tickMs, options.signal);
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    await engine.close();
    const current = readPidFile(paths.pidPath);
    if (current?.pid === process.pid) rmSync(paths.pidPath, { force: true });
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function summarizeDaemon(paths: EnginePaths): { pid: DaemonPidFile | null; alive: boolean } {
  const pid = readPidFile(paths.pidPath);
  return { pid, alive: pid ? isAlive(pid.pid) : false };
}
