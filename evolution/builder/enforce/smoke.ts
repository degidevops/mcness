import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import type { CandidateProposal } from "../strategy/propose.ts";
import { resolveSafePath } from "../path-safety.ts";
import { validateCandidatePolicy } from "./admit.ts";
import { validateProposalArtifacts } from "./validate-artifact.ts";

export interface SmokeTestResult {
  passed: boolean;
  reasons: string[];
}

export type SmokeRunner = (
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
) => { status: number | null; stdout: string; stderr: string };

export const defaultSmokeRunner: SmokeRunner = (
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
) => {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env: env ?? process.env,
  });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
};

function buildSandboxEnv(sandboxHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: sandboxHome,
    XDG_CONFIG_HOME: join(sandboxHome, ".config"),
    XDG_CACHE_HOME: join(sandboxHome, ".cache"),
    XDG_DATA_HOME: join(sandboxHome, ".local", "share"),
    TMPDIR: join(sandboxHome, "tmp"),
  };
  mkdirSync(join(sandboxHome, "tmp"), { recursive: true });
  mkdirSync(join(sandboxHome, ".config"), { recursive: true });
  mkdirSync(join(sandboxHome, ".cache"), { recursive: true });
  return env;
}

function hasRuntimeError(stderr: string): boolean {
  return /^\s*(?:Error|TypeError|SyntaxError|ReferenceError):/im.test(stderr) || /Failed to load extension/i.test(stderr);
}

export function runSmokeTest(
  candidate: CandidateProposal,
  smokeRunner: SmokeRunner = defaultSmokeRunner
): SmokeTestResult {
  const policyReasons = [...validateCandidatePolicy(candidate), ...validateProposalArtifacts(candidate).reasons];
  if (policyReasons.length > 0) {
    return { passed: false, reasons: policyReasons };
  }
  const reasons: string[] = [];
  const extensionChanges = candidate.changes.filter(
    (ch) =>
      ch.action !== "delete" &&
      ch.content &&
      (ch.path.split("/").includes("extensions") || ch.path.endsWith("index.ts") || ch.path.endsWith("index.js"))
  );
  const skillChanges = candidate.changes.filter(
    (ch) => ch.action !== "delete" && ch.content && ch.path.split("/").includes("skills") && ch.path.endsWith("SKILL.md")
  );

  if (extensionChanges.length === 0 && skillChanges.length === 0) {
    return { passed: true, reasons: ["No extension or skill changes requiring sandbox runtime verification"] };
  }

  const sandboxDir = mkdtempSync(join(tmpdir(), "mcness-smoke-"));
  const sandboxHome = join(sandboxDir, "home");
  mkdirSync(sandboxHome, { recursive: true });
  const env = buildSandboxEnv(sandboxHome);

  try {
    for (const extChange of extensionChanges) {
      const targetPath = resolveSafePath(sandboxDir, extChange.path);
      if (!targetPath) {
        reasons.push(`Unsafe extension path rejected: ${extChange.path}`);
        continue;
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, extChange.content!, "utf8");
      const res = smokeRunner(
        "pi",
        ["--no-extensions", "--extension", targetPath, "--list-models", "gemini"],
        sandboxDir,
        25000,
        env
      );
      if (res.status !== 0 || hasRuntimeError(res.stderr || "")) {
        const errMsg = (res.stderr || res.stdout || `Process exited with status ${res.status}`).trim();
        reasons.push(`Runtime verification failed for extension ${extChange.path}: ${errMsg.split("\n")[0]}`);
      }
    }

    for (const skillChange of skillChanges) {
      const targetPath = resolveSafePath(sandboxDir, skillChange.path);
      if (!targetPath) {
        reasons.push(`Unsafe skill path rejected: ${skillChange.path}`);
        continue;
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, skillChange.content!, "utf8");
      const res = smokeRunner(
        "pi",
        ["--no-skills", "--skill", targetPath, "--list-models", "gemini"],
        sandboxDir,
        25000,
        env
      );
      if (res.status !== 0 || hasRuntimeError(res.stderr || "")) {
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
    reasons:
      reasons.length === 0
        ? ["All candidate extensions and skills passed runtime verification in sandbox"]
        : reasons,
  };
}
