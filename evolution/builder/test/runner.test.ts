import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../../../scripts/mcness.mjs";

const RUNNER = fileURLToPath(new URL("../../../scripts/mcness.mjs", import.meta.url));

const WATCH_STUB = `
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = process.cwd();
const lock = join(root, "evolution", "builder", "watch.lock");
console.log("stub watcher args=" + process.argv.slice(2).join(" "));
mkdirSync(join(root, "evolution", "reports"), { recursive: true });
writeFileSync(lock, String(process.pid));
const shutdown = () => {
  try {
    if (readFileSync(lock, "utf-8").trim() === String(process.pid)) unlinkSync(lock);
  } catch {}
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
setInterval(() => {}, 1000);
`;

const DASHBOARD_STUB = `
import { createServer } from "node:http";
const port = Number(process.env.MCNESS_PORT || 3110);
createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ok");
}).listen(port, "127.0.0.1", () => console.log("stub dashboard " + port));
`;

function setupRoot() {
  const root = mkdtempSync(join(tmpdir(), "mcness-runner-"));
  mkdirSync(join(root, "evolution", "builder"), { recursive: true });
  mkdirSync(join(root, "evolution", "reports"), { recursive: true });
  writeFileSync(join(root, "evolution", "builder", "watch.ts"), WATCH_STUB);
  writeFileSync(join(root, "evolution", "builder", "dashboard.ts"), DASHBOARD_STUB);
  return root;
}

function runCli(root, args) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: root,
    env: { ...process.env, MCNESS_ROOT: root },
    encoding: "utf-8",
    timeout: 30000,
  });
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  return false;
}

test("runner parseArgs defaults and validation", () => {
  const start = parseArgs(["start"]);
  assert.equal(start.command, "start");
  assert.equal(start.target, "watcher");
  assert.equal(start.options.apply, false);
  assert.equal(start.options.dryRun, true);

  assert.equal(parseArgs(["stop"]).target, "all");
  assert.equal(parseArgs(["status"]).target, "all");
  assert.equal(parseArgs(["logs"]).target, "all");
  assert.equal(parseArgs(["restart"]).target, "watcher");

  const all = parseArgs(["start", "all", "--apply", "--min-gap", "15", "--port=3456"]);
  assert.equal(all.target, "all");
  assert.equal(all.options.apply, true);
  assert.equal(all.options.dryRun, false);
  assert.equal(all.options.minGap, 15);
  assert.equal(all.options.port, 3456);

  const logs = parseArgs(["logs", "watcher", "--lines", "25", "-f"]);
  assert.equal(logs.target, "watcher");
  assert.equal(logs.options.lines, 25);
  assert.equal(logs.options.follow, true);

  assert.throws(() => parseArgs(["watch", "--apply", "--dry-run"]), /mutually exclusive/);
  assert.throws(() => parseArgs(["start", "watcher", "--if-due"]), /not valid for start/);
  assert.throws(() => parseArgs(["dashboard", "--apply"]), /not valid for dashboard/);
  assert.throws(() => parseArgs(["start", "dashboard", "--apply"]), /only valid for watcher/);
  assert.throws(() => parseArgs(["logs", "watcher", "--lines", "0"]), /positive integer/);
  assert.throws(() => parseArgs(["start", "unknown-service"]), /unknown service/);
});

test("runner starts, reports, logs, and stops background watcher", async () => {
  const root = setupRoot();
  try {
    let res = runCli(root, ["start", "watcher"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /watcher started/);
    assert.match(res.stdout, /dry-run/);

    const pidPath = join(root, ".mcness-run", "watcher.pid");
    const meta = JSON.parse(readFileSync(pidPath, "utf-8"));
    assert.ok(meta.pid > 0);
    assert.equal(meta.mode, "dry-run");
    assert.ok(meta.args.includes("--dry-run"));
    assert.ok(existsSync(join(root, "evolution", "builder", "watch.lock")));

    res = runCli(root, ["start", "watcher"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /already running/);

    res = runCli(root, ["status", "watcher"]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /running pid=/);
    assert.match(res.stdout, /mode=dry-run/);

    const hasLog = await waitFor(() => {
      const out = runCli(root, ["logs", "watcher", "--lines", "20"]);
      return out.status === 0 && /stub watcher args=--dry-run/.test(out.stdout);
    });
    assert.ok(hasLog, "watcher output should be captured in runner log");

    res = runCli(root, ["stop", "watcher"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /watcher stopped/);
    assert.equal(existsSync(pidPath), false);
    assert.equal(existsSync(join(root, "evolution", "builder", "watch.lock")), false);

    res = runCli(root, ["status", "watcher"]);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /stopped/);
  } finally {
    runCli(root, ["stop", "all"]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runner --apply switches watcher out of dry-run", async () => {
  const root = setupRoot();
  try {
    const res = runCli(root, ["start", "watcher", "--apply"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /apply/);

    const meta = JSON.parse(readFileSync(join(root, ".mcness-run", "watcher.pid"), "utf-8"));
    assert.equal(meta.mode, "apply");
    assert.equal(meta.args.includes("--dry-run"), false);
  } finally {
    runCli(root, ["stop", "all"]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runner starts all services, checks dashboard, and stops all", async () => {
  const root = setupRoot();
  const port = await freePort();
  try {
    let res = runCli(root, ["start", "all", "--port", String(port)]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /watcher started/);
    assert.match(res.stdout, /dashboard started/);
    assert.match(res.stdout, new RegExp(`http://127\\.0\\.0\\.1:${port}`));

    const dashMeta = JSON.parse(readFileSync(join(root, ".mcness-run", "dashboard.pid"), "utf-8"));
    assert.equal(dashMeta.port, port);

    const response = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(response.status, 200);
    await response.arrayBuffer();

    res = runCli(root, ["status"]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /watcher\s+running/);
    assert.match(res.stdout, /dashboard\s+running/);

    const hasDashboardLog = await waitFor(() => {
      const out = runCli(root, ["logs", "dashboard", "--lines", "10"]);
      return out.status === 0 && out.stdout.includes(`stub dashboard ${port}`);
    });
    assert.ok(hasDashboardLog, "dashboard output should be captured in runner log");

    res = runCli(root, ["stop", "all"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /watcher stopped/);
    assert.match(res.stdout, /dashboard stopped/);

    res = runCli(root, ["status"]);
    assert.equal(res.status, 1);
  } finally {
    runCli(root, ["stop", "all"]);
    rmSync(root, { recursive: true, force: true });
  }
});
