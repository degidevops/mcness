import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEvolutionCycle } from "../run-cycle.ts";

test("run-cycle: stops synthesizing at per-cycle candidate patch cap and reports deferred backlog", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcness-cycle-"));
  mkdirSync(join(root, "evolution", "ledger"), { recursive: true });
  mkdirSync(join(root, "evolution", "bench", "suite"), { recursive: true });
  writeFileSync(
    join(root, "evolution", "bench", "suite", "smoke.ts"),
    "export async function runTask() { return { pass: true, score: 1 }; }\n"
  );

  const entries: string[] = [];
  for (let i = 0; i < 150; i++) {
    const signature = `sig-${String(i).padStart(3, "0")}`;
    for (let occurrence = 0; occurrence < 2; occurrence++) {
      entries.push(JSON.stringify({
        ts: `2026-12-30T00:${String(i % 60).padStart(2, "0")}:${String(occurrence).padStart(2, "0")}Z`,
        type: "tool_error",
        session_id: `s-${i}`,
        entry_ref: `e-${occurrence}`,
        task_ref: null,
        signature,
        detail: {
          toolName: "bash",
          command: `node scripts/check-${i}.mjs`,
          errorPreview: `ENOENT: no such file or directory, open '/tmp/mcness-${i}/input.json'`,
        },
      }));
    }
  }
  const ledgerPath = join(root, "evolution", "ledger", "signals.jsonl");
  writeFileSync(ledgerPath, entries.join("\n") + "\n");

  const previousLedgerPath = process.env.MCNESS_LEDGER_PATH;
  process.env.MCNESS_LEDGER_PATH = ledgerPath;
  try {
    const report = await runEvolutionCycle({ dryRun: true, root });
    assert.equal(report.qualifying_clusters, 150);
    assert.equal(report.proposals_generated, 100);
    assert.equal(report.admitted_count, 100);
    assert.equal(report.deferred_count, 50);
    assert.ok(report.notes.some((n) => n.includes("Per-cycle candidate patch cap reached")));
  } finally {
    if (previousLedgerPath === undefined) delete process.env.MCNESS_LEDGER_PATH;
    else process.env.MCNESS_LEDGER_PATH = previousLedgerPath;
  }
});

test("run-cycle: synthesizer quality gate rejects generic boilerplate proposals", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcness-cycle-quality-"));
  mkdirSync(join(root, "evolution", "ledger"), { recursive: true });
  mkdirSync(join(root, "evolution", "bench", "suite"), { recursive: true });
  writeFileSync(
    join(root, "evolution", "bench", "suite", "smoke.ts"),
    "export async function runTask() { return { pass: true, score: 1 }; }\n"
  );
  const entries = [0, 1].map((occurrence) =>
    JSON.stringify({
      ts: `2026-12-30T00:00:0${occurrence}Z`,
      type: "tool_error",
      session_id: "s-generic",
      entry_ref: `e-${occurrence}`,
      task_ref: null,
      signature: "sig_generic_quality",
      detail: {
        toolName: "bash",
        command: "node scripts/check.mjs",
        errorPreview: "ENOENT: no such file or directory, open '/tmp/data/input.json'",
      },
    })
  );
  const ledgerPath = join(root, "evolution", "ledger", "signals.jsonl");
  writeFileSync(ledgerPath, entries.join("\n") + "\n");

  const previousLedgerPath = process.env.MCNESS_LEDGER_PATH;
  process.env.MCNESS_LEDGER_PATH = ledgerPath;
  try {
    const report = await runEvolutionCycle({
      dryRun: true,
      root,
      synthesizer: {
        name: "generic-test",
        synthesize: async () => ({
          id: "cand-generic-test",
          target_layer: "L3",
          trigger_signature: "sig_generic_quality",
          title: "Automated mitigation",
          description: "Auto-generated mitigation guidance for repeated failure",
          changes: [
            {
              path: "evolution/artifacts/skills/mcness-mitigation-sig/SKILL.md",
              action: "create",
              content:
                "---\nname: mcness-mitigation-sig\ndescription: Auto-generated mitigation guidance\n---\n# Auto-Generated Mitigation Guidance\n\nWhen signature `sig_generic_quality` repeats, investigate the exact failed operation. Reproduce it, identify the root cause, apply the smallest Layer 3 correction, and rerun the full benchmark gate.\n",
            },
          ],
          explanation: "Generic auto-generated guidance for the repeated signature",
        }),
      },
    });
    assert.equal(report.proposals_generated, 1);
    assert.equal(report.admitted_count, 0);
    assert.equal(report.rejected_count, 1);
    assert.ok(report.notes.some((n) => n.includes("REJECTED by quality gate")));
  } finally {
    if (previousLedgerPath === undefined) delete process.env.MCNESS_LEDGER_PATH;
    else process.env.MCNESS_LEDGER_PATH = previousLedgerPath;
  }
});

function setupCycleRoot(prefix: string, entries: string[]): { root: string; ledgerPath: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, "evolution", "ledger"), { recursive: true });
  mkdirSync(join(root, "evolution", "bench", "suite"), { recursive: true });
  writeFileSync(
    join(root, "evolution", "bench", "suite", "smoke.ts"),
    "export async function runTask() { return { pass: true, score: 1 }; }\n",
  );
  const ledgerPath = join(root, "evolution", "ledger", "signals.jsonl");
  writeFileSync(ledgerPath, entries.join("\n") + "\n");
  return { root, ledgerPath };
}

function makeSignal(signature: string, occurrence: number, detail: Record<string, unknown>): string {
  return JSON.stringify({
    ts: `2026-12-30T00:00:${String(occurrence).padStart(2, "0")}Z`,
    type: "tool_error",
    session_id: `s-${signature}-${occurrence}`,
    entry_ref: `e-${signature}-${occurrence}`,
    task_ref: null,
    signature,
    detail,
  });
}

test("run-cycle: prefilters clusters without concrete evidence and prioritizes grounded clusters", async () => {
  const entries: string[] = [];
  for (let i = 0; i < 10; i++) entries.push(makeSignal("sig-no-evidence", i, { toolName: "bash", errorPreview: "failed" }));
  for (let i = 0; i < 5; i++) entries.push(makeSignal("sig-high", i, { errorPreview: "ENOENT /tmp/high/input.json" }));
  for (let i = 0; i < 2; i++) entries.push(makeSignal("sig-low", i, { errorPreview: "EACCES /tmp/low/file.json" }));
  const { root, ledgerPath } = setupCycleRoot("mcness-cycle-sort-", entries);
  const calls: string[] = [];
  const previousLedgerPath = process.env.MCNESS_LEDGER_PATH;
  process.env.MCNESS_LEDGER_PATH = ledgerPath;
  try {
    const report = await runEvolutionCycle({
      dryRun: true,
      root,
      synthesizer: {
        name: "capture-order",
        synthesize: async (cluster) => {
          calls.push(cluster.signature);
          return null;
        },
      },
    });
    assert.deepEqual(calls, ["sig-high", "sig-low"]);
    assert.equal(report.qualifying_clusters, 3);
    assert.equal(report.skipped_count, 1);
    assert.ok(report.notes.some((n) => n.includes("no concrete evidence tokens")));
    assert.ok(report.notes.some((n) => n.includes("Prioritized 2 actionable cluster")));
  } finally {
    if (previousLedgerPath === undefined) delete process.env.MCNESS_LEDGER_PATH;
    else process.env.MCNESS_LEDGER_PATH = previousLedgerPath;
  }
});

test("run-cycle: backs off rejected clusters and retries when evidence changes", async () => {
  const entries = [
    makeSignal("sig-backoff", 0, { errorPreview: "ENOENT /tmp/backoff/input.json" }),
    makeSignal("sig-backoff", 1, { errorPreview: "ENOENT /tmp/backoff/input.json" }),
  ];
  const { root, ledgerPath } = setupCycleRoot("mcness-cycle-backoff-", entries);
  const calls: string[] = [];
  const previousLedgerPath = process.env.MCNESS_LEDGER_PATH;
  process.env.MCNESS_LEDGER_PATH = ledgerPath;
  try {
    const synthesizer = {
      name: "null-capture",
      synthesize: async (cluster: { signature: string }) => {
        calls.push(cluster.signature);
        return null;
      },
    };
    const first = await runEvolutionCycle({ dryRun: true, root, synthesizer });
    assert.equal(first.rejected_count, 1);
    assert.equal(calls.length, 1);

    const second = await runEvolutionCycle({ dryRun: true, root, synthesizer });
    assert.equal(calls.length, 1);
    assert.equal(second.skipped_count, 1);
    assert.equal(second.rejected_count, 0);
    assert.ok(second.notes.some((n) => n.includes("retry backoff")));

    writeFileSync(
      ledgerPath,
      [
        ...entries,
        makeSignal("sig-backoff", 2, { errorPreview: "EACCES /tmp/backoff/other.json" }),
      ].join("\n") + "\n",
    );
    const third = await runEvolutionCycle({ dryRun: true, root, synthesizer });
    assert.equal(calls.length, 2);
    assert.equal(third.rejected_count, 1);
  } finally {
    if (previousLedgerPath === undefined) delete process.env.MCNESS_LEDGER_PATH;
    else process.env.MCNESS_LEDGER_PATH = previousLedgerPath;
  }
});

test("run-cycle: times out hung synthesis, aborts its signal, and emits live heartbeats", async () => {
  const entries = [
    makeSignal("sig-hang", 0, { errorPreview: "ENOENT /tmp/hang/input.json" }),
    makeSignal("sig-hang", 1, { errorPreview: "ENOENT /tmp/hang/input.json" }),
  ];
  const { root, ledgerPath } = setupCycleRoot("mcness-cycle-timeout-", entries);
  const previousLedgerPath = process.env.MCNESS_LEDGER_PATH;
  process.env.MCNESS_LEDGER_PATH = ledgerPath;
  let capturedSignal: AbortSignal | undefined;
  const logs: string[] = [];
  try {
    const report = await runEvolutionCycle({
      dryRun: true,
      root,
      clusterTimeoutMs: 90,
      heartbeatMs: 25,
      onLog: (line) => logs.push(line),
      synthesizer: {
        name: "hang",
        synthesize: (_cluster, context) => {
          capturedSignal = context?.signal;
          return new Promise(() => {});
        },
      },
    });
    assert.equal(capturedSignal?.aborted, true);
    assert.equal(report.rejected_count, 1);
    assert.equal(report.proposals_generated, 0);
    assert.ok(report.notes.some((n) => n.includes("synthesis timed out")));
    assert.ok(logs.some((line) => line.startsWith("Synthesizing cluster sig-hang")));
    assert.ok(logs.some((line) => line.startsWith("Heartbeat: synthesizing cluster sig-hang")));
    const attempts = await import("../cluster-attempts.ts").then((m) => m.readClusterAttempts(root));
    assert.equal(attempts["sig-hang"]?.outcome, "timeout");
  } finally {
    if (previousLedgerPath === undefined) delete process.env.MCNESS_LEDGER_PATH;
    else process.env.MCNESS_LEDGER_PATH = previousLedgerPath;
  }
});
