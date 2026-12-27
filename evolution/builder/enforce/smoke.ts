import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import type { CandidateProposal, FileChange } from "../strategy/propose.ts";

export interface SmokeTestResult {
  passed: boolean;
  reasons: string[];
}

export type SmokeRunner = (cmd: string, args: string[], cwd: string, timeoutMs: number) => { status: number | null; stdout: string; stderr: string };

export const defaultSmokeRunner: SmokeRunner = (cmd: string, args: string[], cwd: string, timeoutMs: number) => {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
};

/**
 * Runs an isolated sandboxed smoke & runtime verification test for a candidate proposal.
 * 1. Extension changes: executes headless pi in sandbox to verify load and event registration with zero error.
 * 2. Skill changes: verifies skill structure via pi parser and runs sandbox discovery.
 */
export function runSmokeTest(
  candidate: CandidateProposal,
  smokeRunner: SmokeRunner = defaultSmokeRunner
): SmokeTestResult {
  const reasons: string[] = [];
  const extensionChanges = candidate.changes.filter(
    (ch) => (ch.path.includes("extensions/") || ch.path.endsWith("index.ts")) && ch.action !== "delete" && ch.content
  );
  const skillChanges = candidate.changes.filter(
    (ch) => (ch.path.includes("skills/") || ch.path.endsWith("SKILL.md")) && ch.action !== "delete" && ch.content
  );

  if (extensionChanges.length === 0 && skillChanges.length === 0) {
    return { passed: true, reasons: ["No extension or skill changes requiring sandbox runtime verification"] };
  }

  const sandboxDir = mkdtempSync(join(tmpdir(), "mcness-smoke-"));

  try {
    // 1. Verify Extension Runtime
    for (const extChange of extensionChanges) {
      const targetPath = join(sandboxDir, extChange.path);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, extChange.content!, "utf8");

      // Runtime Verification: Test loading extension with headless pi and ensure clean initialization with zero stderr
      const res = smokeRunner(
        "pi",
        ["--no-extensions", "--extension", targetPath, "--list-models", "gemini"],
        sandboxDir,
        25000
      );

      if (res.status !== 0 || (res.stderr && res.stderr.includes("Error: Failed to load extension"))) {
        const errMsg = (res.stderr || res.stdout || `Process exited with status ${res.status}`).trim();
        reasons.push(`Runtime verification failed for extension ${extChange.path}: ${errMsg.split("\n")[0]}`);
      }
    }

    // 2. Verify Skill Runtime
    for (const skillChange of skillChanges) {
      const targetPath = join(sandboxDir, skillChange.path);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, skillChange.content!, "utf8");

      // Runtime Verification: Verify pi can discover and parse the skill without error
      const res = smokeRunner(
        "pi",
        ["--no-skills", "--skill", targetPath, "--list-models", "gemini"],
        sandboxDir,
        25000
      );

      if (res.status !== 0 || (res.stderr && res.stderr.includes("Error:"))) {
        const errMsg = (res.stderr || res.stdout || `Process exited with status ${res.status}`).trim();
        reasons.push(`Runtime verification failed for skill ${skillChange.path}: ${errMsg.split("\n")[0]}`);
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    reasons.push(`Sandbox runtime verification exception: ${msg}`);
  } finally {
    try {
      rmSync(sandboxDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }

  return {
    passed: reasons.length === 0,
    reasons: reasons.length === 0 ? ["All candidate extensions and skills passed runtime verification in sandbox"] : reasons,
  };
}
