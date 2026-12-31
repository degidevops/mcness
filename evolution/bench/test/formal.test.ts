import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

test("TLA+ formal verification: TLC checks durable McnessLifecycle model and proves 6 named invariants", (t) => {
  const root = process.cwd();
  const tlaPath = join(root, "evolution/constitution/formal/McnessLifecycle.tla");
  const cfgPath = join(root, "evolution/constitution/formal/McnessLifecycle.cfg");
  const jarPath = "/data/data/com.termux/files/home/tla/tla2tools.jar";

  assert.ok(existsSync(tlaPath), "TLA+ spec exists");
  assert.ok(existsSync(cfgPath), "TLA+ config exists");

  if (!existsSync(jarPath)) {
    t.skip("tla2tools.jar not found at expected path");
    return;
  }

  const output = execSync(
    `java -cp "${jarPath}" tlc2.TLC -nowarning "${tlaPath}"`,
    {
      cwd: join(root, "evolution/constitution/formal"),
      encoding: "utf-8",
      timeout: 30000,
    }
  );

  assert.match(output, /Model checking completed\. No error has been found\./);
  for (const invariant of [
    "TypeOK",
    "L1NonTampering",
    "BoundedCaps",
    "ApprovalGate",
    "NoDuplicateSideEffects",
    "CrashResumeConsistent",
  ]) {
    assert.match(execSync(`grep -c '^INVARIANT ${invariant}$' "${cfgPath}"`, { encoding: "utf-8" }), /^1\n?$/);
  }
  assert.doesNotMatch(output, /Invariant .* is violated/);
  assert.doesNotMatch(output, /Deadlock reached/);
});
