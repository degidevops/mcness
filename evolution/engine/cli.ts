#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { enginePaths, type EnginePaths } from "./storage.ts";
import { daemonRunning, readPidFile, runDaemon, summarizeDaemon } from "./daemon.ts";
import { collectState, startEngineDashboard } from "./dashboard.ts";
import { writeSpoolRequest } from "./spool.ts";
import { openEngineViewer } from "./storage.ts";
import { importLegacyConfig } from "../core/model/importer.ts";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const HELP = `mcness — durable harness-agnostic engine

Usage:
  mcness <command> [options]

Commands:
  daemon [--once]          Run the engine daemon in the foreground
  start [--port N]         Start daemon + dashboard in the background
  stop                     Stop background daemon + dashboard
  status                   Show daemon and dashboard status (exit 1 if not running)
  export                   Print engine state as JSON (read-only)
  approvals                List pending approvals (read-only)
  approve <id> [--decision S]  Queue approval for an id
  reject <id> [--decision S]   Queue rejection for an id
  dashboard [--port N]     Run the dashboard in the foreground
  doctor                   Check engine environment
  import-config [--dry-run]  Re-import routing/models/credentials from Pi agent config
  help                     Show this help

Environment:
  MCNESS_HOME          Base directory for engine state (default ~/.mcness)
  MCNESS_DB_PATH       SQLite database path (default $MCNESS_HOME/engine.sqlite)
  MCNESS_LEDGER_PATH   Ledger path (default $MCNESS_HOME/signals.jsonl)
  MCNESS_CONTROL_DIR   Control spool directory (default $MCNESS_HOME/control)
`;

function paths(): EnginePaths {
  return enginePaths(ROOT);
}

function runDir(p: EnginePaths): string {
  return join(ROOT, ".mcness-run");
}

function dashboardPidPath(p: EnginePaths): string {
  return join(runDir(p), "dashboard.pid");
}

function dashboardLogPath(p: EnginePaths): string {
  return join(runDir(p), "dashboard.log");
}

function parseFlags(args: string[]): Map<string, string | true> {
  const flags = new Map<string, string | true>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const name = arg.slice(2);
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(name, next);
      index += 1;
    } else {
      flags.set(name, true);
    }
  }
  return flags;
}

function flagNumber(flags: Map<string, string | true>, name: string): number | undefined {
  const value = flags.get(name);
  if (value === undefined) return undefined;
  if (value === true) throw new Error(`--${name} requires a value`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`--${name} must be a positive integer`);
  return parsed;
}

function assertKnownFlags(flags: Map<string, string | true>, allowed: string[]): void {
  for (const name of flags.keys()) {
    if (!allowed.includes(name)) throw new Error(`unknown flag: --${name}`);
  }
}

function readPid(path: string): number | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" ? parsed.pid : null;
  } catch {
    return null;
  }
}

function alive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function spawnDetached(script: string, args: string[], logPath: string, pidPath: string | null, env: NodeJS.ProcessEnv): void {
  mkdirSync(join(logPath, ".."), { recursive: true });
  const logFd = openSync(logPath, "a");
  const child = spawn(process.execPath, [script, ...args], { detached: true, stdio: ["ignore", logFd, logFd], env });
  closeSync(logFd);
  child.unref();
  if (pidPath && child.pid) {
    writeFileSync(pidPath, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }));
  }
}

async function cmdDaemon(flags: Map<string, string | true>): Promise<number> {
  assertKnownFlags(flags, ["once"]);
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await runDaemon({ root: ROOT, paths: paths(), once: flags.has("once"), signal: controller.signal });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  return 0;
}

async function cmdDashboard(flags: Map<string, string | true>): Promise<number> {
  assertKnownFlags(flags, ["port"]);
  const port = flagNumber(flags, "port") ?? envPort() ?? 3110;
  const server = await startEngineDashboard({ paths: paths(), root: ROOT, port });
  process.stdout.write(`mcness dashboard ${server.url}\n`);
  await new Promise<void>((resolveStop) => {
    process.once("SIGINT", () => resolveStop());
    process.once("SIGTERM", () => resolveStop());
  });
  await server.close();
  return 0;
}

function envPort(): number | undefined {
  const raw = process.env.MCNESS_PORT;
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

async function cmdStart(flags: Map<string, string | true>): Promise<number> {
  assertKnownFlags(flags, ["port"]);
  const p = paths();
  mkdirSync(runDir(p), { recursive: true });
  mkdirSync(p.home, { recursive: true });

  const daemonPid = daemonPidPath(p);
  if (!daemonRunning(daemonPid)) {
    spawnDetached(SELF, ["daemon"], daemonLogPath(p), null, process.env);
  }
  const dashPid = dashboardPidPath(p);
  const port = flagNumber(flags, "port") ?? envPort() ?? 3110;
  if (!alive(readPid(dashPid))) {
    spawnDetached(SELF, ["dashboard", "--port", String(port)], dashboardLogPath(p), dashPid, process.env);
  }
  process.stdout.write(`started daemon + dashboard (port ${port})\n`);
  return 0;
}

function daemonPidPath(p: EnginePaths): string {
  return join(runDir(p), "daemon.pid");
}

function daemonLogPath(p: EnginePaths): string {
  return join(runDir(p), "daemon.log");
}

async function stopDaemon(p: EnginePaths): Promise<void> {
  const daemonPid = daemonPidPath(p);
  const info = readPidFile(daemonPid);
  if (info && alive(info.pid)) {
    try {
      writeSpoolRequest(p.controlDir, "stop", { pid: info.pid, token: info.token });
    } catch {
      // fall through to signal below
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && daemonRunning(daemonPid)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  const current = readPidFile(daemonPid);
  if (current && alive(current.pid)) {
    try {
      process.kill(current.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  rmSync(daemonPid, { force: true });
}

async function cmdStop(_flags: Map<string, string | true>): Promise<number> {
  const p = paths();
  await stopDaemon(p);
  const dashPidPath = dashboardPidPath(p);
  const dashPid = readPid(dashPidPath);
  if (alive(dashPid)) {
    try {
      process.kill(dashPid as number, "SIGTERM");
    } catch {
      // already gone
    }
  }
  rmSync(dashPidPath, { force: true });
  process.stdout.write("stopped daemon + dashboard\n");
  return 0;
}

function cmdStatus(_flags: Map<string, string | true>): number {
  const p = paths();
  const daemon = summarizeDaemon(p);
  const dashPid = readPid(dashboardPidPath(p));
  const dashAlive = alive(dashPid);
  process.stdout.write(
    JSON.stringify(
      {
        daemon: { running: daemon.alive, pid: daemon.pid?.pid ?? null },
        dashboard: { running: dashAlive, pid: dashAlive ? dashPid : null },
      },
      null,
      2
    ) + "\n"
  );
  return daemon.alive && dashAlive ? 0 : 1;
}

async function cmdApprovals(flags: Map<string, string | true>): Promise<number> {
  assertKnownFlags(flags, []);
  const p = paths();
  if (!existsSync(p.dbPath)) {
    process.stdout.write("[]\n");
    return 0;
  }
  const viewer = await openEngineViewer(p);
  try {
    const rows = await viewer.db.all<{
      id: string;
      kind: string;
      status: string;
      payload: string;
      created_at: string;
    }>(
      "SELECT id, kind, status, payload, created_at FROM mcness_approvals WHERE status = 'pending' ORDER BY created_at",
    );
    process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
    return 0;
  } finally {
    await viewer.close();
  }
}

function cmdDecision(
  action: "approve" | "reject",
  approvalId: string,
  flags: Map<string, string | true>,
): number {
  assertKnownFlags(flags, ["decision"]);
  const rawDecision = flags.get("decision");
  if (rawDecision === true) throw new Error("--decision requires a value");
  const p = paths();
  writeSpoolRequest(p.controlDir, action, {
    approvalId,
    decision: typeof rawDecision === "string" ? rawDecision : undefined,
  });
  process.stdout.write(JSON.stringify({ queued: true, action, approvalId }) + "\n");
  return 0;
}

function cmdImportConfig(flags: Map<string, string | true>): number {
  assertKnownFlags(flags, ["dry-run"]);
  const p = paths();
  const result = importLegacyConfig({
    home: p.home,
    piAgentDir: process.env.MCNESS_PI_AGENT_DIR,
    root: ROOT,
    write: !flags.has("dry-run"),
    onlyMissing: false,
  });
  process.stdout.write(
    JSON.stringify(
      {
        home: result.home,
        wrote: result.wrote,
        primary: result.routing.virtual.primary,
        fallbacks: result.routing.virtual.fallbacks,
        key_pool_providers: result.routing.key_pool_providers,
        provider_ids: result.providerIds,
        credential_providers: result.credentialProviders,
      },
      null,
      2,
    ) + "\n",
  );
  return 0;
}

function cmdDoctor(_flags: Map<string, string | true>): Promise<number> {
  const p = paths();
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const checks = [
    { name: "node>=22", ok: nodeMajor >= 22, detail: process.versions.node },
    { name: "engine module", ok: existsSync(SELF), detail: SELF },
    { name: "home", ok: existsSync(p.home), detail: p.home },
    { name: "database", ok: existsSync(p.dbPath), detail: p.dbPath },
    { name: "ledger", ok: existsSync(p.ledgerPath), detail: p.ledgerPath },
    { name: "routing config", ok: existsSync(join(p.home, "routing.json")), detail: join(p.home, "routing.json") },
    { name: "model config", ok: existsSync(join(p.home, "models.json")), detail: join(p.home, "models.json") },
    { name: "credentials", ok: existsSync(join(p.home, "credentials.json")), detail: join(p.home, "credentials.json") },
  ];
  const ok = checks.every((check) => check.ok);
  process.stdout.write(JSON.stringify({ ok, checks }, null, 2) + "\n");
  return Promise.resolve(ok ? 0 : 1);
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === "approve" || command === "reject") {
    const approvalId = rest[0];
    if (!approvalId || approvalId.startsWith("--")) {
      process.stderr.write(`usage: mcness ${command} <id> [--decision S]\n`);
      return 2;
    }
    let flags: Map<string, string | true>;
    try {
      flags = parseFlags(rest.slice(1));
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
    try {
      return cmdDecision(command, approvalId, flags);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  let flags: Map<string, string | true>;
  try {
    flags = parseFlags(rest);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  try {
    switch (command) {
      case "daemon":
        return await cmdDaemon(flags);
      case "dashboard":
        return await cmdDashboard(flags);
      case "start":
        return await cmdStart(flags);
      case "stop":
        return await cmdStop(flags);
      case "status":
        return cmdStatus(flags);
      case "export":
        assertKnownFlags(flags, []);
        process.stdout.write(JSON.stringify(await collectState(paths()), null, 2) + "\n");
        return 0;
      case "approvals":
        return await cmdApprovals(flags);
      case "doctor":
        return await cmdDoctor(flags);
      case "import-config":
        return cmdImportConfig(flags);
      default:
        process.stderr.write(`unknown command: ${command}\n`);
        return 2;
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SELF)) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}
