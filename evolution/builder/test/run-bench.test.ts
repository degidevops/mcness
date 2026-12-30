import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runBench } from "../run-bench.ts";

test("runBench: isolates tasks in child processes and records task failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "bench-isolation-"));
  const suiteDir = join(root, "evolution", "bench", "suite");
  mkdirSync(suiteDir, { recursive: true });
  writeFileSync(
    join(suiteDir, "a-throws.ts"),
    "export async function runTask() { throw new Error('boom-task'); }\n"
  );
  writeFileSync(
    join(suiteDir, "b-good.ts"),
    "export async function runTask() { return { pass: true, score: 1, detail: 'ok' }; }\n"
  );
  writeFileSync(
    join(suiteDir, "c-malformed.ts"),
    "export async function notTask() { return {}; }\n"
  );

  const summary = await runBench("HEAD", root);
  assert.equal(summary.total_tasks, 3);
  assert.equal(summary.passed_tasks, 1);
  const thrown = summary.results.find((r) => r.id === "a-throws");
  assert.equal(thrown?.pass, false);
  assert.equal(thrown?.failure_class, "bench_execution_error");
  assert.ok(thrown?.detail?.includes("boom-task"));
  const good = summary.results.find((r) => r.id === "b-good");
  assert.equal(good?.pass, true);
  const malformed = summary.results.find((r) => r.id === "c-malformed");
  assert.equal(malformed?.failure_class, "malformed_bench_task");
});
