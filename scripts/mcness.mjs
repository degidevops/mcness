#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TARGET_COMMANDS = new Set(["start", "stop", "restart", "status", "logs"]);
const SIMPLE_COMMANDS = new Set(["doctor", "test", "prove", "bench", "reflect", "cycle"]);
const COMMANDS = new Set([
  ...TARGET_COMMANDS,
  ...SIMPLE_COMMANDS,
  "watch",
  "dashboard",
  "help",
]);

const ALLOWED_FLAGS = {
  watch: new Set(["dry-run", "apply", "if-due", "min-gap"]),
  dashboard: new Set(["port"]),
  start: new Set(["dry-run", "apply", "min-gap", "port"]),
  restart: new Set(["dry-run", "apply", "min-gap", "port"]),
  stop: new Set(),
  status: new Set(),
  logs: new Set(["lines", "follow"]),
  doctor: new Set(),
  test: new Set(),
  prove: new Set(),
  bench: new Set(),
  reflect: new Set(),
  cycle: new Set(),
  help: new Set(),
};

const HELP_TEXT = `mcness runner — cross-platform control for the self-evolution harness

Usage:
  node scripts/mcness.mjs <command> [target] [options]

Commands:
  doctor                     Run environment health check
  test                       Run full test suite
  prove                      Run mcness feature proof script
  bench                      Run deterministic benchmark
  reflect                    Reflect Pi transcripts into ledger
  cycle                      Run one evolution cycle (dry-run)
  watch [flags]              Run watcher in foreground (safe dry-run by default)
  dashboard [--port N]       Run dashboard in foreground (default port 3110)
  start [service] [flags]    Start background service: watcher|dashboard|all (default watcher)
  stop [service]             Stop background service: watcher|dashboard|all (default all)
  restart [service] [flags]  Stop then start service (default watcher)
  status [service]           Show process status (default all; exit 1 if not all running)
  logs [service] [flags]     Show service logs (default all)
  help                       Show this help

Watcher flags:
  --apply                    Real apply mode (default is --dry-run)
  --dry-run                  Explicit dry-run mode (safe default)
  --if-due                   Foreground one-shot: run cycle iff due, then exit (watch only)
  --min-gap N                Override minimum minutes between cycles

Other flags:
  --port N                   Dashboard port (default: env MCNESS_PORT or 3110)
  --lines N                  Log lines to show (default 50)
  -f, --follow               Follow logs (single service only)
  -h, --help                 Show help

Runtime files:
  .mcness-run/<service>.pid  Background process metadata
  .mcness-run/logs/          Runner-captured process logs
  evolution/builder/*.lock   Watcher/cycle locks
  evolution/reports/watcher.log  Structured watcher activity log

Examples:
  node scripts/mcness.mjs start
  node scripts/mcness.mjs start all --apply --port 3110
  node scripts/mcness.mjs watch --if-due --dry-run
  node scripts/mcness.mjs status
  node scripts/mcness.mjs logs watcher --lines 100
  node scripts/mcness.mjs logs watcher --follow
  node scripts/mcness.mjs stop all
`;

export class UsageError extends Error {}

function isMainModule() {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

function canonicalTarget(raw) {
  const value = raw.toLowerCase();
  if (value === "watcher" || value === "watch") return "watcher";
  if (value === "dashboard" || value === "dash") return "dashboard";
  if (value === "all") return "all";
  throw new UsageError(`unknown service: ${raw} (expected watcher|dashboard|all)`);
}

function expandTarget(target) {
  return target === "all" ? ["watcher", "dashboard"] : [target];
}

function parsePositiveNumber(value, flag, { integer = false, max } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || (integer && !Number.isInteger(num))) {
    throw new UsageError(`${flag} requires a positive ${integer ? "integer" : "number"}, got: ${value}`);
  }
  if (max !== undefined && num > max) {
    throw new UsageError(`${flag} must be <= ${max}, got: ${value}`);
  }
  return num;
}

export function parseArgs(argv) {
  const tokens = [];
  for (const raw of argv) {
    if (raw.startsWith("--") && raw.includes("=")) {
      const idx = raw.indexOf("=");
      tokens.push(raw.slice(0, idx), raw.slice(idx + 1));
    } else {
      tokens.push(raw);
    }
  }

  if (tokens.length === 0 || tokens.includes("-h") || tokens.includes("--help")) {
    return { command: "help", target: null, options: {} };
  }

  const command = tokens[0];
  if (!COMMANDS.has(command)) {
    throw new UsageError(`unknown command: ${command}`);
  }

  const allowed = ALLOWED_FLAGS[command];
  const options = {
    apply: false,
    ifDue: false,
    minGap: undefined,
    port: undefined,
    lines: 50,
    follow: false,
  };
  let dryRun = false;
  let apply = false;
  let target = null;

  const checkAllowed = (flagKey, rawFlag) => {
    if (!allowed.has(flagKey)) {
      throw new UsageError(`option ${rawFlag} is not valid for ${command}`);
    }
  };

  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "-h" || token === "--help") {
      return { command: "help", target: null, options: {} };
    }
    if (token === "-f" || token === "--follow") {
      checkAllowed("follow", token);
      options.follow = true;
      continue;
    }
    if (token === "--dry-run") {
      checkAllowed("dry-run", token);
      dryRun = true;
      continue;
    }
    if (token === "--apply") {
      checkAllowed("apply", token);
      apply = true;
      continue;
    }
    if (token === "--if-due") {
      checkAllowed("if-due", token);
      options.ifDue = true;
      continue;
    }
    if (token === "--min-gap" || token === "--port" || token === "--lines") {
      const flagKey = token.slice(2);
      checkAllowed(flagKey, token);
      const value = tokens[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new UsageError(`${token} requires a value`);
      }
      i += 1;
      if (token === "--min-gap") {
        options.minGap = parsePositiveNumber(value, token);
      } else if (token === "--port") {
        options.port = parsePositiveNumber(value, token, { integer: true, max: 65535 });
      } else {
        options.lines = parsePositiveNumber(value, token, { integer: true, max: 100000 });
        if (!Number.isInteger(options.lines)) throw new UsageError(`${token} requires an integer`);
      }
      continue;
    }
    if (token.startsWith("-")) {
      throw new UsageError(`unknown option: ${token}`);
    }
    if (!TARGET_COMMANDS.has(command)) {
      throw new UsageError(`unexpected argument: ${token}`);
    }
    if (target !== null) {
      throw new UsageError(`unexpected extra argument: ${token}`);
    }
    target = canonicalTarget(token);
  }

  if (dryRun && apply) {
    throw new UsageError("--dry-run and --apply are mutually exclusive");
  }

  if (command === "dashboard" && apply) {
    throw new UsageError("--apply is not valid for dashboard");
  }
  if ((command === "start" || command === "restart") && target === "dashboard" && apply) {
    throw new UsageError("--apply is only valid for watcher");
  }

  options.apply = apply;
  options.dryRun = !apply;

  let resolvedTarget = null;
  if (TARGET_COMMANDS.has(command)) {
    resolvedTarget = target ?? (command === "start" || command === "restart" ? "watcher" : "all");
  }

  return { command, target: resolvedTarget, options };
}

function resolveRoot(explicit) {
  if (explicit) return resolve(explicit);
  if (process.env.MCNESS_ROOT) return resolve(process.env.MCNESS_ROOT);
  return SCRIPT_ROOT;
}

function pathsFor(root) {
  const runDir = join(root, ".mcness-run");
  const logDir = join(runDir, "logs");
  return {
    runDir,
    logDir,
    watcher: {
      pid: join(runDir, "watcher.pid"),
      log: join(logDir, "watcher.log"),
      lock: join(root, "evolution", "builder", "watch.lock"),
    },
    dashboard: {
      pid: join(runDir, "dashboard.pid"),
      log: join(logDir, "dashboard.log"),
    },
  };
}

function readPidFile(path) {
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    if (raw && Number.isInteger(raw.pid) && raw.pid > 0) return raw;
  } catch {
    /* missing or malformed */
  }
  return null;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function readLockPid(path) {
  try {
    const pid = parseInt(readFileSync(path, "utf-8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function resolveServiceLogPath(root, service) {
  const paths = pathsFor(root);
  if (service === "watcher") {
    if (existsSync(paths.watcher.log)) return paths.watcher.log;
    const structured = join(root, "evolution", "reports", "watcher.log");
    if (existsSync(structured)) return structured;
    return paths.watcher.log;
  }
  return paths.dashboard.log;
}

export function getServiceStatus(root, service) {
  const paths = pathsFor(root);
  const logPath = resolveServiceLogPath(root, service);
  const meta = readPidFile(paths[service].pid);
  if (meta && isProcessAlive(meta.pid)) {
    const status = {
      service,
      running: true,
      pid: meta.pid,
      meta,
      source: "runner",
      logPath,
    };
    if (service === "watcher") {
      try {
        const state = JSON.parse(readFileSync(join(root, "evolution", "builder", "watch-state.json"), "utf-8"));
        if (typeof state.deferredCount === "number" && Number.isFinite(state.deferredCount)) {
          status.deferredCount = Math.max(0, Math.trunc(state.deferredCount));
        }
      } catch {
        /* optional */
      }
    }
    return status;
  }
  if (service === "watcher") {
    const lockPid = readLockPid(paths.watcher.lock);
    if (lockPid && isProcessAlive(lockPid)) {
      return {
        service,
        running: true,
        pid: lockPid,
        meta: null,
        source: "lock",
        logPath,
      };
    }
  }
  return {
    service,
    running: false,
    pid: null,
    meta,
    stalePid: meta?.pid ?? null,
    source: null,
    logPath,
  };
}

function resolveDashboardPort(options, env = process.env) {
  if (options.port !== undefined) return options.port;
  const raw = env.MCNESS_PORT;
  if (raw !== undefined && raw !== "") {
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new UsageError(`MCNESS_PORT must be an integer 1-65535, got: ${raw}`);
    }
    return port;
  }
  return 3110;
}

function watcherArgs(options, { includeIfDue }) {
  const args = [];
  if (!options.apply) args.push("--dry-run");
  if (includeIfDue && options.ifDue) args.push("--if-due");
  if (options.minGap !== undefined) args.push("--min-gap", String(options.minGap));
  return args;
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function tailLog(path, lines = 12) {
  try {
    const text = readFileSync(path, "utf-8").replace(/\r\n/g, "\n");
    const split = text.split("\n");
    if (split[split.length - 1] === "") split.pop();
    return split.slice(-lines).join("\n");
  } catch {
    return "";
  }
}

async function waitForReady(root, service, pid, meta, state, timeoutMs = 15000) {
  const paths = pathsFor(root);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (state.spawnError) {
      throw new Error(`spawn failed: ${state.spawnError.message}`);
    }
    if (state.exited) {
      const signalPart = state.signal ? `, signal=${state.signal}` : "";
      throw new Error(`process exited during startup (code=${state.code ?? "null"}${signalPart})`);
    }
    if (service === "watcher") {
      if (readLockPid(paths.watcher.lock) === pid) return;
    } else {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 500);
        try {
          const res = await fetch(`http://127.0.0.1:${meta.port}/`, { signal: controller.signal });
          await res.arrayBuffer().catch(() => {});
          if (res.status < 500) return;
        } finally {
          clearTimeout(timer);
        }
      } catch {
        /* not ready yet */
      }
    }
    await delay(100);
  }
  throw new Error(`${service} did not become ready within ${timeoutMs}ms`);
}

export async function startService(root, service, options) {
  const existing = getServiceStatus(root, service);
  if (existing.running) {
    const suffix = existing.source === "lock" ? ", external" : "";
    throw new Error(`${service} is already running (pid ${existing.pid}${suffix})`);
  }

  const paths = pathsFor(root);
  mkdirSync(paths.logDir, { recursive: true });
  if (existsSync(paths[service].pid)) {
    try {
      unlinkSync(paths[service].pid);
    } catch {
      /* ignore */
    }
  }

  const meta = {
    service,
    pid: 0,
    startedAt: new Date().toISOString(),
  };
  let nodeArgs;
  let env = process.env;
  if (service === "watcher") {
    const args = watcherArgs(options, { includeIfDue: false });
    nodeArgs = [join(root, "evolution", "builder", "watch.ts"), ...args];
    meta.mode = options.apply ? "apply" : "dry-run";
    meta.args = args;
  } else {
    const port = resolveDashboardPort(options);
    nodeArgs = [join(root, "evolution", "builder", "dashboard.ts")];
    env = { ...process.env, MCNESS_PORT: String(port) };
    meta.port = port;
    meta.args = [];
  }

  const logPath = paths[service].log;
  const fd = openSync(logPath, "a");
  let child;
  try {
    child = spawn(process.execPath, nodeArgs, {
      cwd: root,
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
      env,
    });
  } finally {
    closeSync(fd);
  }

  if (!child.pid) {
    throw new Error(`${service} failed to spawn`);
  }
  meta.pid = child.pid;
  writeFileSync(paths[service].pid, JSON.stringify(meta, null, 2) + "\n");

  const startupState = { spawnError: null, exited: false, code: null, signal: null };
  child.once("error", (err) => {
    startupState.spawnError = err;
  });
  child.once("exit", (code, signal) => {
    startupState.exited = true;
    startupState.code = code;
    startupState.signal = signal;
  });

  try {
    await waitForReady(root, service, child.pid, meta, startupState);
  } catch (err) {
    if (isProcessAlive(child.pid)) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        /* ignore */
      }
      await delay(300);
      if (isProcessAlive(child.pid)) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }
    try {
      unlinkSync(paths[service].pid);
    } catch {
      /* ignore */
    }
    if (service === "watcher" && readLockPid(paths.watcher.lock) === child.pid) {
      try {
        unlinkSync(paths.watcher.lock);
      } catch {
        /* ignore */
      }
    }
    const tail = tailLog(logPath);
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message} (log: ${logPath}${tail ? `\n--- log tail ---\n${tail}` : ""})`);
  }

  child.unref();
  return getServiceStatus(root, service);
}

async function waitForDeath(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await delay(100);
  }
  return !isProcessAlive(pid);
}

export async function stopService(root, service) {
  const paths = pathsFor(root);
  const meta = readPidFile(paths[service].pid);
  let pid = meta && isProcessAlive(meta.pid) ? meta.pid : null;
  if (!pid && service === "watcher") {
    const lockPid = readLockPid(paths.watcher.lock);
    if (lockPid && isProcessAlive(lockPid)) pid = lockPid;
  }

  if (!pid) {
    try {
      if (existsSync(paths[service].pid)) unlinkSync(paths[service].pid);
    } catch {
      /* ignore */
    }
    return { stopped: false, wasRunning: false };
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    if (!err || err.code !== "ESRCH") {
      throw new Error(`failed to signal ${service} (pid ${pid}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let dead = await waitForDeath(pid, 5000);
  if (!dead) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
    dead = await waitForDeath(pid, 1500);
  }
  if (!dead) {
    throw new Error(`failed to stop ${service} (pid ${pid})`);
  }

  try {
    unlinkSync(paths[service].pid);
  } catch {
    /* ignore */
  }
  if (service === "watcher" && readLockPid(paths.watcher.lock) === pid) {
    try {
      unlinkSync(paths.watcher.lock);
    } catch {
      /* ignore */
    }
  }
  return { stopped: true, wasRunning: true, pid };
}

function formatStatus(status) {
  const label = status.service.padEnd(9);
  if (!status.running) {
    const stale = status.stalePid ? ` (stale pid ${status.stalePid})` : "";
    return `${label} stopped${stale}`;
  }
  const extra = [];
  if (status.source === "lock") extra.push("source=lock");
  if (status.service === "watcher") {
    const mode = status.meta?.mode ?? (status.source === "lock" ? "unknown" : "dry-run");
    extra.push(`mode=${mode}`);
    if (typeof status.deferredCount === "number") extra.push(`deferred=${status.deferredCount}`);
  } else {
    const port = status.meta?.port ?? 3110;
    extra.push(`url=http://127.0.0.1:${port}`);
  }
  extra.push(`log=${status.logPath}`);
  return `${label} running pid=${status.pid} ${extra.join(" ")}`;
}

function runNodeForeground(root, args, env = process.env) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: "inherit",
      env,
    });
    let finished = false;
    const cleanup = () => {
      finished = true;
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    };
    const forward = (signal) => {
      if (finished) return;
      try {
        child.kill(signal);
      } catch {
        /* child already gone */
      }
    };
    const onSigInt = () => forward("SIGINT");
    const onSigTerm = () => forward("SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
    child.once("error", (err) => {
      cleanup();
      console.error(`mcness: failed to run node: ${err.message}`);
      resolveRun(1);
    });
    child.once("close", (code, signal) => {
      cleanup();
      resolveRun(code ?? (signal ? 130 : 1));
    });
  });
}

function tailLines(text, count) {
  if (count <= 0) return "";
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-count).join("\n");
}

function readBuffer(path) {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

async function followFile(path, initialOffset) {
  let offset = initialOffset;
  await new Promise((resolveFollow) => {
    const timer = setInterval(() => {
      try {
        const data = readFileSync(path);
        if (data.length < offset) offset = 0;
        if (data.length > offset) {
          process.stdout.write(data.subarray(offset));
          offset = data.length;
        }
      } catch {
        /* wait for file */
      }
    }, 500);
    const stop = () => {
      clearInterval(timer);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolveFollow();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  return 0;
}

async function showLogs(root, service, options) {
  const logPath = resolveServiceLogPath(root, service);
  const buffer = readBuffer(logPath);
  if (options.follow) {
    if (buffer === null) {
      console.log(`(waiting for log: ${logPath})`);
      return followFile(logPath, 0);
    }
    const tail = tailLines(buffer.toString("utf8"), options.lines);
    if (tail) process.stdout.write(tail.endsWith("\n") ? tail : `${tail}\n`);
    return followFile(logPath, buffer.length);
  }
  if (buffer === null) {
    console.log(`(no log at ${logPath})`);
    return 0;
  }
  const tail = tailLines(buffer.toString("utf8"), options.lines);
  if (tail) {
    process.stdout.write(tail.endsWith("\n") ? tail : `${tail}\n`);
  } else {
    console.log("(log is empty)");
  }
  return 0;
}

async function runSimpleCommand(root, command) {
  const builder = join(root, "evolution", "builder");
  const verifyScripts = join(root, ".pi", "skills", "verify-mcness", "scripts");
  switch (command) {
    case "doctor":
      return runNodeForeground(root, [join(verifyScripts, "doctor.mjs")]);
    case "prove":
      return runNodeForeground(root, [join(verifyScripts, "prove.mjs")]);
    case "test":
      return runNodeForeground(root, [
        "--test",
        "evolution/ledger/test/",
        "evolution/bench/test/",
        "evolution/builder/test/",
      ]);
    case "bench":
      return runNodeForeground(root, [join(builder, "run-bench.ts")]);
    case "reflect":
      return runNodeForeground(root, [join(builder, "reflect.ts")]);
    case "cycle":
      return runNodeForeground(root, [join(builder, "run-cycle.ts")]);
    default:
      throw new Error(`unhandled command: ${command}`);
  }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const root = resolveRoot(deps.root);
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`mcness: ${err.message}`);
      console.error('Run "node scripts/mcness.mjs help" for usage.');
      return 2;
    }
    throw err;
  }

  try {
    switch (parsed.command) {
      case "help":
        console.log(HELP_TEXT);
        return 0;
      case "doctor":
      case "test":
      case "prove":
      case "bench":
      case "reflect":
      case "cycle":
        return await runSimpleCommand(root, parsed.command);
      case "watch": {
        const args = watcherArgs(parsed.options, { includeIfDue: true });
        return await runNodeForeground(root, [
          join(root, "evolution", "builder", "watch.ts"),
          ...args,
        ]);
      }
      case "dashboard": {
        const port = resolveDashboardPort(parsed.options);
        return await runNodeForeground(
          root,
          [join(root, "evolution", "builder", "dashboard.ts")],
          { ...process.env, MCNESS_PORT: String(port) },
        );
      }
      case "start":
      case "restart": {
        const services = expandTarget(parsed.target);
        let failed = false;
        for (const service of services) {
          if (parsed.command === "restart") {
            try {
              const stopped = await stopService(root, service);
              if (stopped.stopped) {
                console.log(`${service} stopped (pid ${stopped.pid})`);
              }
            } catch (err) {
              console.error(`mcness: ${service}: ${err instanceof Error ? err.message : String(err)}`);
              failed = true;
              continue;
            }
          }
          try {
            const status = await startService(root, service, parsed.options);
            if (service === "watcher") {
              console.log(`watcher started (pid ${status.pid}, ${status.meta?.mode ?? "dry-run"})`);
              console.log("  log: node scripts/mcness.mjs logs watcher");
            } else {
              const port = status.meta?.port ?? 3110;
              console.log(`dashboard started (pid ${status.pid})`);
              console.log(`  url: http://127.0.0.1:${port}`);
              console.log("  log: node scripts/mcness.mjs logs dashboard");
            }
          } catch (err) {
            console.error(`mcness: ${service}: ${err instanceof Error ? err.message : String(err)}`);
            failed = true;
          }
        }
        return failed ? 1 : 0;
      }
      case "stop": {
        let failed = false;
        for (const service of expandTarget(parsed.target)) {
          try {
            const result = await stopService(root, service);
            if (result.stopped) {
              console.log(`${service} stopped (pid ${result.pid})`);
            } else {
              console.log(`${service} not running`);
            }
          } catch (err) {
            console.error(`mcness: ${service}: ${err instanceof Error ? err.message : String(err)}`);
            failed = true;
          }
        }
        return failed ? 1 : 0;
      }
      case "status": {
        const services = expandTarget(parsed.target);
        const statuses = services.map((service) => getServiceStatus(root, service));
        for (const status of statuses) console.log(formatStatus(status));
        return statuses.every((status) => status.running) ? 0 : 1;
      }
      case "logs": {
        const services = expandTarget(parsed.target);
        if (parsed.options.follow && services.length > 1) {
          console.error(`mcness: --follow requires a single service (watcher or dashboard)`);
          return 2;
        }
        if (services.length > 1) {
          for (const service of services) {
            console.log(`==> ${service} (${resolveServiceLogPath(root, service)}) <==`);
            await showLogs(root, service, parsed.options);
          }
          return 0;
        }
        return await showLogs(root, services[0], parsed.options);
      }
      default:
        console.error(`mcness: unhandled command: ${parsed.command}`);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`mcness: ${err.message}`);
      return 2;
    }
    console.error(`mcness: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (isMainModule()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
