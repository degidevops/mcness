#!/usr/bin/env node
import { execSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const root = process.cwd();
let failed = 0;
let tempDirs = [];

function pass(msg) {
  console.log(`\x1b[32m✔ [PASS]\x1b[0m ${msg}`);
}

function fail(msg, err) {
  console.error(`\x1b[31m✘ [FAIL]\x1b[0m ${msg}`);
  if (err) console.error(err);
  failed++;
}

function check(condition, msg, err) {
  if (condition) pass(msg);
  else fail(msg, err);
}

function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function cleanupTemps() {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  tempDirs = [];
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function runTestFiles(files) {
  return execSync(`node --test ${files.map((f) => JSON.stringify(join(root, f))).join(" ")}`, {
    cwd: root,
    encoding: "utf-8",
  });
}

function passCount(out) {
  const match = out.match(/^\s*ℹ pass\s+(\d+)/m);
  return match ? Number(match[1]) : 0;
}

console.log("=== PROVING MCNESS HARNESS FEATURES DIRECTLY ===\n");

try {
  const docOut = execSync(`node "${join(root, ".pi/skills/verify-mcness/scripts/doctor.mjs")}"`, {
    cwd: root,
    encoding: "utf-8",
  });
  check(
    docOut.includes("100% HEALTHY and SAFE"),
    "Doctor check confirmed healthy runtime & locked constitutional caps",
    "Doctor output did not contain expected health confirmation",
  );
} catch (e) {
  fail("Doctor script execution threw", e.message);
}

try {
  const recOut = runTestFiles([
    "evolution/ledger/test/core.test.ts",
    "evolution/builder/test/reflect.test.ts",
  ]);
  check(
    passCount(recOut) >= 19 && recOut.includes("fail 0"),
    `Feature 1A: Out-of-band reflector & ledger tests verified (${passCount(recOut)} pass)`,
    "Feature 1A: Reflector & ledger tests did not match expected pass count",
  );

  const t = tmp("prove-reflect-");
  mkdirSync(join(t, "sessions"), { recursive: true });
  writeFileSync(
    join(t, "sessions", "a.jsonl"),
    [
      JSON.stringify({ type: "session", id: "s-live", timestamp: "2026-12-29T10:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: "m1",
        timestamp: "2026-12-29T10:00:01.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "saya tidak memiliki akses terminal" }],
        },
      }),
    ].join("\n") + "\n",
  );
  const env = {
    ...process.env,
    MCNESS_SESSIONS_DIR: join(t, "sessions"),
    MCNESS_LEDGER_PATH: join(t, "signals.jsonl"),
  };
  const runReflect = () =>
    execSync(`node "${join(root, "evolution/builder/reflect.ts")}"`, {
      cwd: t,
      env,
      encoding: "utf-8",
    });
  const out1 = runReflect();
  const out2 = runReflect();
  const ledgerLines = readFileSync(join(t, "signals.jsonl"), "utf-8").trim().split("\n").filter(Boolean);
  const signal = ledgerLines.length > 0 ? JSON.parse(ledgerLines[0]) : null;
  check(
    out1.includes("emitted 1 signals") &&
      out2.includes("emitted 0 signals") &&
      ledgerLines.length === 1 &&
      signal?.type === "failed_check" &&
      signal?.detail?.anomaly === "capability_denial",
    "Feature 1B: Isolated CLI reflection emitted one capability-denial signal and was idempotent on rescan",
    `Unexpected reflector drive: ${out1.trim()} / ${out2.trim()} / lines=${ledgerLines.length}`,
  );
} catch (e) {
  fail("Feature 1: Reflector & ledger execution failed", e.message);
}

try {
  const benchRaw = execSync(`node "${join(root, "evolution/builder/run-bench.ts")}"`, {
    cwd: root,
    encoding: "utf-8",
  });
  const bench = JSON.parse(benchRaw);
  check(
    bench.pass_rate === 1 && bench.overall_score === 1 && bench.total_tasks === 5,
    `Feature 2A: Benchmark runner returned pass_rate=1.0 across all ${bench.total_tasks} tasks`,
    `Feature 2A: Benchmark result invalid: ${JSON.stringify(bench)}`,
  );
  const addOnlyOut = runTestFiles(["evolution/bench/test/add-only.test.ts"]);
  check(
    addOnlyOut.includes("fail 0"),
    "Feature 2B: L2 add-only tests pass (no deleted bench files, mandatory anchors present)",
    "Feature 2B: Add-only tests failed",
  );
} catch (e) {
  fail("Feature 2: Benchmark runner / add-only check failed", e.message);
}

try {
  const t = tmp("prove-engine-");
  const env = {
    ...process.env,
    MCNESS_HOME: t,
    MCNESS_DB_PATH: join(t, "engine.sqlite"),
    MCNESS_LEDGER_PATH: join(t, "signals.jsonl"),
    MCNESS_CONTROL_DIR: join(t, "control"),
  };
  execSync(`node "${join(root, "evolution/engine/cli.ts")}" daemon --once`, {
    cwd: root,
    env,
    encoding: "utf-8",
  });
  const dbExists = existsSync(join(t, "engine.sqlite"));
  const lockFiles = ["watch.lock", "cycle.lock"].filter((name) => existsSync(join(t, name)));
  const exportOut = execSync(`node "${join(root, "evolution/engine/cli.ts")}" export`, {
    cwd: root,
    env,
    encoding: "utf-8",
  });
  const exported = JSON.parse(exportOut);
  const approvalsOut = execSync(`node "${join(root, "evolution/engine/cli.ts")}" approvals`, {
    cwd: root,
    env,
    encoding: "utf-8",
  });
  const engineTests = runTestFiles([
    "evolution/engine/test/tasks.test.ts",
    "evolution/engine/test/trigger-eval.test.ts",
    "evolution/engine/test/ingest.test.ts",
  ]);
  check(
    dbExists &&
      lockFiles.length === 0 &&
      typeof exported.counts === "object" &&
      approvalsOut.trim() === "[]" &&
      passCount(engineTests) >= 24 &&
      engineTests.includes("fail 0"),
    `Feature 3: Durable engine one-shot tick created SQLite state with no lock files; trigger/ingest/tasks tests pass (${passCount(engineTests)} pass)`,
    `Feature 3: Durable engine check failed (db=${dbExists}, locks=${lockFiles.join(",")})`,
  );
} catch (e) {
  fail("Feature 3: Durable engine check failed", e.message);
}

try {
  const t = tmp("prove-dashboard-");
  const port = await freePort();
  const dashProc = spawn("node", [join(root, "evolution/engine/cli.ts"), "dashboard", "--port", String(port)], {
    cwd: root,
    env: {
      ...process.env,
      MCNESS_HOME: t,
      MCNESS_DB_PATH: join(t, "engine.sqlite"),
      MCNESS_LEDGER_PATH: join(t, "signals.jsonl"),
      MCNESS_CONTROL_DIR: join(t, "control"),
      MCNESS_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  dashProc.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  try {
    let html = "";
    let api = null;
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        if (res.ok) {
          html = await res.text();
          const apiRes = await fetch(`http://127.0.0.1:${port}/api/state`);
          if (apiRes.ok) api = await apiRes.json();
          break;
        }
      } catch {
        /* retry until server is ready */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const ok =
      html.includes("mcness engine") &&
      html.includes("Approvals") &&
      api &&
      typeof api.counts === "object" &&
      typeof api.daemon === "object" &&
      Array.isArray(api.approvals);
    check(ok, "Feature 4: Read-only dashboard served HTML with approvals table and valid /api/state JSON", stderr);
  } finally {
    if (dashProc.exitCode === null) {
      dashProc.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          dashProc.kill("SIGKILL");
          resolve();
        }, 2000);
        dashProc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
} catch (e) {
  fail("Feature 4: Dashboard live check failed", e.message);
}

try {
  const tlcOut = runTestFiles(["evolution/bench/test/formal.test.ts"]);
  const skipMatch = tlcOut.match(/skip(?:ped)?\s+(\d+)/i);
  const skipped = skipMatch ? Number(skipMatch[1]) : 0;
  check(
    tlcOut.includes("pass 1") && tlcOut.includes("fail 0") && skipped === 0,
    "Feature 5: TLA+ durable lifecycle verification passed (TLC checked 6 named invariants and deadlock freedom)",
    `Feature 5: Formal verification failed or skipped (skipped=${skipped})`,
  );
} catch (e) {
  fail("Feature 5: Formal verification failed", e.message);
}

try {
  const home = tmp("prove-swarm-home-");
  const piRoot = tmp("prove-swarm-pi-");
  const beforeWorktrees = execSync("git worktree list", { cwd: root, encoding: "utf-8" }).trim().split("\n").length;
  const beforeBranches = execSync("git branch", { cwd: root, encoding: "utf-8" }).trim().split("\n").filter(Boolean).length;
  const swOut = execSync(
    `node --test ${[
      "evolution/builder/test/propose-swarm.test.ts",
      "evolution/builder/test/worktree-gate.test.ts",
      "evolution/builder/test/validator.test.ts",
      "evolution/builder/test/deploy.test.ts",
    ]
      .map((f) => JSON.stringify(join(root, f)))
      .join(" ")}`,
    {
      cwd: root,
      env: { ...process.env, MCNESS_HOME: home, MCNESS_PI_AGENT_ROOT: piRoot },
      encoding: "utf-8",
    },
  );
  const afterWorktrees = execSync("git worktree list", { cwd: root, encoding: "utf-8" }).trim().split("\n").length;
  const afterBranches = execSync("git branch", { cwd: root, encoding: "utf-8" }).trim().split("\n").filter(Boolean).length;
  check(
    swOut.includes("fail 0") &&
      afterWorktrees === beforeWorktrees &&
      afterBranches === beforeBranches,
    "Feature 6: Swarm adapter, worktree gate, agent validation, and dstack deploy/mirror/sync tests pass with zero worktree/branch residue",
    `Feature 6: Swarm integration check failed (wt ${beforeWorktrees}->${afterWorktrees}, br ${beforeBranches}->${afterBranches})`,
  );
} catch (e) {
  fail("Feature 6: Swarm integration check failed", e.message);
}

try {
  const pubOut = runTestFiles([
    "evolution/builder/test/publish.test.ts",
    "evolution/builder/test/apply.test.ts",
    "evolution/engine/test/enforce.test.ts",
  ]);
  check(
    pubOut.includes("fail 0") && passCount(pubOut) >= 8,
    `Feature 7: Durable apply/publish/deploy/rollback chain verified (mcness + dstack PRs, fail-closed, rebase rollback; ${passCount(pubOut)} pass)`,
    "Feature 7: Durable publish chain tests failed",
  );
} catch (e) {
  fail("Feature 7: Durable publish chain check failed", e.message);
}

cleanupTemps();

console.log("\n================================================");
if (failed === 0) {
  console.log("\x1b[32mALL 7 FEATURES PROVEN WORKING DIRECTLY ON DISK & RUNTIME.\x1b[0m");
  process.exit(0);
} else {
  console.error(`\x1b[31m${failed} VERIFICATION CHECKS FAILED.\x1b[0m`);
  process.exit(1);
}
