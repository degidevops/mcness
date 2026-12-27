#!/usr/bin/env node
/**
 * Verification script applying "principle-prove-it-works":
 * Directly drives all 5 features in verify-mcness and checks real values.
 */
import { execSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
let failed = 0;

function pass(msg) {
  console.log(`\x1b[32m✔ [PASS]\x1b[0m ${msg}`);
}

function fail(msg, err) {
  console.error(`\x1b[31m✘ [FAIL]\x1b[0m ${msg}`);
  if (err) console.error(err);
  failed++;
}

console.log("=== PROVING MCNESS HARNESS FEATURES DIRECTLY ===\n");

// 1. Doctor verification
try {
  const docOut = execSync(`node "${join(root, ".pi/skills/verify-mcness/scripts/doctor.mjs")}"`, {
    encoding: "utf-8",
  });
  if (docOut.includes("100% HEALTHY and SAFE")) {
    pass("Doctor check confirmed healthy runtime & locked constitutional caps");
  } else {
    fail("Doctor output did not contain expected health confirmation");
  }
} catch (e) {
  fail("Doctor script execution threw", e.message);
}

// 2. Feature 1: In-Band Signal Recorder & Ledger
try {
  const recOut = execSync(`node --test "${join(root, ".pi/extensions/signal-recorder/test/recorder.test.ts")}"`, {
    encoding: "utf-8",
  });
  if (recOut.includes("pass 12") && recOut.includes("fail 0")) {
    pass("Feature 1: Signal recorder verified (12/12 tests pass, zero-behavior invariant and swarm telemetry hold)");
  } else {
    fail("Feature 1: Signal recorder tests did not match expected pass count");
  }
} catch (e) {
  fail("Feature 1: Signal recorder execution failed", e.message);
}

// 3. Feature 2: Benchmark Runner & Add-Only Invariant
try {
  const benchRaw = execSync(`node "${join(root, "evolution/builder/run-bench.ts")}"`, {
    encoding: "utf-8",
  });
  const bench = JSON.parse(benchRaw);
  if (bench.pass_rate === 1 && bench.total_tasks === 5) {
    pass(`Feature 2A: Benchmark runner returned pass_rate=1.0 across all ${bench.total_tasks} tasks`);
  } else {
    fail(`Feature 2A: Benchmark pass_rate is ${bench.pass_rate}`);
  }

  const addOnlyOut = execSync(`node --test "${join(root, "evolution/bench/test/add-only.test.ts")}"`, {
    encoding: "utf-8",
  });
  if (addOnlyOut.includes("fail 0")) {
    pass("Feature 2B: L2 add-only gate verified (forbids task or anchor deletion)");
  } else {
    fail("Feature 2B: Add-only tests failed");
  }
} catch (e) {
  fail("Feature 2: Benchmark runner / add-only check failed", e.message);
}

// 4. Feature 3: Watcher Daemon
try {
  const watchOut = execSync(`node "${join(root, "evolution/builder/watch.ts")}" --if-due --dry-run`, {
    encoding: "utf-8",
  });
  pass(`Feature 3A: Watcher invocation cleanly handled (${watchOut.trim()})`);

  const watchTestOut = execSync(`node --test "${join(root, "evolution/builder/test/watch.test.ts")}"`, {
    encoding: "utf-8",
  });
  if (watchTestOut.includes("fail 0")) {
    pass("Feature 3B: Watcher unit tests verified (PID locks, tailing, cooldown)");
  } else {
    fail("Feature 3B: Watcher tests failed");
  }
} catch (e) {
  fail("Feature 3: Watcher daemon check failed", e.message);
}

// 5. Feature 4: Live Web Dashboard (Spawn real HTTP server, fetch via curl, assert HTML)
async function verifyDashboard() {
  return new Promise((resolve) => {
    const dashProc = spawn("node", [join(root, "evolution/builder/dashboard.ts")], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    setTimeout(async () => {
      try {
        const res = await fetch("http://127.0.0.1:3110");
        const html = await res.text();
        dashProc.kill("SIGTERM");

        if (res.status === 200 && html.includes("mcness — Self-Evolving Harness Dashboard") && html.includes("Live Statechart Lifecycle")) {
          pass("Feature 4: Live Web Dashboard served valid HTTP 200 HTML with Statechart & Backlog panels");
        } else {
          fail(`Feature 4: Dashboard HTTP response invalid (status: ${res.status})`);
        }
      } catch (err) {
        dashProc.kill("SIGTERM");
        fail("Feature 4: Failed to connect to Dashboard HTTP server", err.message);
      }
      resolve();
    }, 1500);
  });
}

// 6. Feature 5: HFSM Statechart Engine & Formal TLC Invariants
function verifyStatechartAndFormal() {
  try {
    const stOut = execSync(`node --test "${join(root, "evolution/builder/test/statechart.test.ts")}"`, {
      encoding: "utf-8",
    });
    if (stOut.includes("fail 0")) {
      pass("Feature 5A: HFSM Statechart engine verified (transitions, dead PID crash recovery)");
    } else {
      fail("Feature 5A: Statechart tests failed");
    }

    const tlcOut = execSync(`node --test "${join(root, "evolution/bench/test/formal.test.ts")}"`, {
      encoding: "utf-8",
    });
    if (tlcOut.includes("fail 0")) {
      pass("Feature 5B: TLA+ formal verification passed (TLC verified 5 constitutional invariants)");
    } else {
      fail("Feature 5B: TLC formal verification failed");
    }
  } catch (e) {
    fail("Feature 5: Statechart or formal verification failed", e.message);
  }
}

// 7. Feature 6: Multi-Agent Swarm Synthesizer & Worktree Gate Isolation
function verifySwarmIntegration() {
  try {
    const swOut = execSync(
      `node --test "${join(root, "evolution/builder/test/propose-swarm.test.ts")}" "${join(root, "evolution/builder/test/worktree-gate.test.ts")}" "${join(root, "evolution/builder/test/validator.test.ts")}"`,
      { encoding: "utf-8" }
    );
    if (swOut.includes("fail 0")) {
      pass("Feature 6: Multi-Agent Swarm pipeline, worktree isolation gate, and swarm agent validator verified");
    } else {
      fail("Feature 6: Swarm integration tests failed");
    }
  } catch (e) {
    fail("Feature 6: Swarm integration check failed", e.message);
  }
}

await verifyDashboard();
verifyStatechartAndFormal();
verifySwarmIntegration();

console.log("\n================================================");
if (failed === 0) {
  console.log("\x1b[32mALL 6 FEATURES PROVEN WORKING DIRECTLY ON DISK & RUNTIME.\x1b[0m");
  process.exit(0);
} else {
  console.error(`\x1b[31m${failed} VERIFICATION CHECKS FAILED.\x1b[0m`);
  process.exit(1);
}
