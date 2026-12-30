import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);

export interface TaskResult {
  id: string;
  category: "suite" | "replay" | "holdout";
  pass: boolean;
  score: number;
  detail?: string;
  failure_class?: string;
}

export interface BenchRunSummary {
  timestamp: string;
  git_ref: string;
  total_tasks: number;
  passed_tasks: number;
  pass_rate: number;
  overall_score: number;
  results: TaskResult[];
}

const RESULT_MARKER = "MCNESS_BENCH_RESULT:";
const TASK_TIMEOUT_MS = 30_000;

const CHILD_RUNNER = `
const taskUrl = process.env.MCNESS_BENCH_TASK;
try {
  const mod = await import(taskUrl);
  if (typeof mod.runTask !== "function") {
    process.stdout.write(${JSON.stringify(RESULT_MARKER)} + JSON.stringify({ malformed: "Module does not export runTask()" }) + "\\n");
  } else {
    const result = await mod.runTask();
    process.stdout.write(${JSON.stringify(RESULT_MARKER)} + JSON.stringify({ result }) + "\\n");
  }
} catch (err) {
  const message = err && typeof err === "object" && "stack" in err ? String(err.stack) : String(err);
  process.stdout.write(${JSON.stringify(RESULT_MARKER)} + JSON.stringify({ error: message }) + "\\n");
}
`;

function parseChildPayload(stdout: string): { result?: unknown; malformed?: string; error?: string } | null {
  const lines = stdout.split(/\r?\n/).filter((line) => line.startsWith(RESULT_MARKER));
  if (lines.length === 0) return null;
  try {
    return JSON.parse(lines[lines.length - 1].slice(RESULT_MARKER.length)) as {
      result?: unknown;
      malformed?: string;
      error?: string;
    };
  } catch {
    return null;
  }
}

async function executeTask(path: string, root: string): Promise<{ result?: unknown; malformed?: string; error?: string }> {
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", CHILD_RUNNER], {
    cwd: root,
    env: { ...process.env, MCNESS_BENCH_TASK: pathToFileURL(path).href },
    timeout: TASK_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
    encoding: "utf-8",
  });
  const payload = parseChildPayload(stdout);
  if (!payload) throw new Error("Bench task produced no result payload");
  return payload;
}

export async function runBench(gitRef: string = "HEAD", root: string = process.cwd()): Promise<BenchRunSummary> {
  const tasks: Array<{ id: string; category: "suite" | "replay" | "holdout"; path: string }> = [];

  const suiteDir = join(root, "evolution/bench/suite");
  if (existsSync(suiteDir)) {
    for (const f of readdirSync(suiteDir)) {
      if (f.endsWith(".ts")) {
        tasks.push({ id: f.replace(/\.ts$/, ""), category: "suite", path: join(suiteDir, f) });
      }
    }
  }

  const replayGrade = join(root, "evolution/bench/replay/grade-replay.ts");
  if (existsSync(replayGrade)) {
    tasks.push({ id: "replay-events", category: "replay", path: replayGrade });
  }

  const holdoutGrade = join(root, "evolution/bench/holdout/grade-holdout.ts");
  if (existsSync(holdoutGrade)) {
    tasks.push({ id: "holdout-invariants", category: "holdout", path: holdoutGrade });
  }

  const results: TaskResult[] = [];

  for (const t of tasks) {
    try {
      const payload = await executeTask(t.path, root);
      if (payload.malformed) {
        results.push({
          id: t.id,
          category: t.category,
          pass: false,
          score: 0.0,
          detail: payload.malformed,
          failure_class: "malformed_bench_task",
        });
        continue;
      }
      if (payload.error) {
        throw new Error(payload.error);
      }
      const rawRes = payload.result;
      if (!rawRes || typeof rawRes !== "object") {
        throw new Error("runTask() returned an invalid result");
      }
      const candidate = rawRes as { pass?: unknown; score?: unknown; detail?: unknown; failure_class?: unknown };
      if (typeof candidate.pass !== "boolean") {
        throw new Error("runTask() result pass must be a boolean");
      }
      const finiteScore =
        typeof candidate.score === "number" && Number.isFinite(candidate.score)
          ? candidate.score
          : candidate.pass
            ? 1.0
            : 0.0;
      if (finiteScore < 0 || finiteScore > 1) {
        throw new Error(`runTask() score out of range [0, 1]: ${String(candidate.score)}`);
      }
      results.push({
        id: t.id,
        category: t.category,
        pass: candidate.pass,
        score: finiteScore,
        detail: typeof candidate.detail === "string" ? candidate.detail : undefined,
        failure_class: typeof candidate.failure_class === "string" ? candidate.failure_class : undefined,
      });
    } catch (err: unknown) {
      const errObj = err as { message?: string; killed?: boolean; signal?: string; code?: string };
      const message = err instanceof Error ? err.message : String(err);
      const timedOut =
        errObj?.killed === true ||
        errObj?.signal === "SIGTERM" ||
        errObj?.code === "ETIMEDOUT" ||
        /timed out|ETIMEDOUT|killed/i.test(message);
      results.push({
        id: t.id,
        category: t.category,
        pass: false,
        score: 0.0,
        detail: timedOut ? `Bench task ${t.id} timed out after ${TASK_TIMEOUT_MS}ms` : `Execution error: ${message}`,
        failure_class: "bench_execution_error",
      });
    }
  }

  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  const avgScore = total > 0 ? results.reduce((acc, r) => acc + r.score, 0) / total : 0;

  return {
    timestamp: new Date().toISOString(),
    git_ref: gitRef,
    total_tasks: total,
    passed_tasks: passed,
    pass_rate: total > 0 ? passed / total : 0,
    overall_score: avgScore,
    results,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runBench().then((summary) => {
    console.log(JSON.stringify(summary, null, 2));
    if (summary.pass_rate < 1.0) {
      process.exit(1);
    }
  });
}
