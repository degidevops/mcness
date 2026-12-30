import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import type { CandidateProposal } from "../strategy/propose.ts";
import type { GateDecision } from "./gate.ts";
import { resolveSafePath } from "../path-safety.ts";
import { validateCandidatePolicy } from "./admit.ts";
import { validateProposalArtifacts } from "./validate-artifact.ts";

export interface RegistryEntry {
  patch_id: string;
  applied_at: string;
  git_commit: string;
  trigger_signature: string;
  before_score: number;
  after_score: number;
  description: string;
}

export function updateLastKnownGood(entry: RegistryEntry, root: string = process.cwd()): void {
  const regPath = join(root, "evolution/reports/last-known-good.json");
  let list: RegistryEntry[] = [];
  if (existsSync(regPath)) {
    const parsed = JSON.parse(readFileSync(regPath, "utf-8"));
    if (!Array.isArray(parsed)) throw new Error("last-known-good.json is not a JSON array");
    list = parsed as RegistryEntry[];
  } else {
    mkdirSync(dirname(regPath), { recursive: true });
  }
  list.push(entry);
  const tmpPath = `${regPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(list, null, 2) + "\n", "utf-8");
  renameSync(tmpPath, regPath);
}

function isMissingPathError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "ENOENT";
}

export function applyPatchCommit(
  candidate: CandidateProposal,
  gateDecision: GateDecision,
  root: string = process.cwd()
): { success: boolean; commitHash?: string; error?: string } {
  const policyReasons = [...validateCandidatePolicy(candidate), ...validateProposalArtifacts(candidate).reasons];
  if (policyReasons.length > 0) {
    return { success: false, error: `Proposal rejected before apply: ${policyReasons.join("; ")}` };
  }

  const planned: { path: string; target: string; action: "modify" | "create" | "delete"; content?: string }[] = [];
  for (const ch of candidate.changes) {
    const target = resolveSafePath(root, ch.path);
    if (!target) return { success: false, error: `Unsafe path rejected: ${ch.path}` };
    planned.push({ path: ch.path, target, action: ch.action, content: ch.content });
  }

  const backups = new Map<string, { existed: boolean; data?: Buffer }>();
  const committedPaths: string[] = [];
  let wroteFiles = false;
  let commitCreated = false;
  let commitHash: string | undefined;

  try {
    for (const p of planned) {
      if (p.action !== "delete" && existsSync(p.target) === false && p.action === "modify") {
        return { success: false, error: `Cannot modify missing file: ${p.path}` };
      }
      backups.set(p.target, { existed: existsSync(p.target), data: existsSync(p.target) ? readFileSync(p.target) : undefined });
      if (p.action === "delete") {
        if (existsSync(p.target)) rmSync(p.target);
      } else {
        mkdirSync(dirname(p.target), { recursive: true });
        writeFileSync(p.target, p.content ?? "", "utf-8");
      }
      wroteFiles = true;
    }

    for (const p of planned) {
      execFileSync("git", ["add", "-A", "--", p.path], { cwd: root, stdio: "ignore" });
      committedPaths.push(p.path);
    }

    const commitMsg = [
      `evolve(${candidate.target_layer.toLowerCase()}): apply patch ${candidate.id}`,
      "",
      `Trigger-Signature: ${candidate.trigger_signature}`,
      `Score-Before: ${gateDecision.before_score}`,
      `Score-After: ${gateDecision.after_score}`,
      `Candidate-Title: ${candidate.title}`,
      "",
      candidate.description,
    ].join("\n");

    execFileSync("git", ["commit", "-m", commitMsg, "--only", "--", ...planned.map((p) => p.path)], {
      cwd: root,
      stdio: "pipe",
    });
    commitCreated = true;
    commitHash = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim();

    updateLastKnownGood(
      {
        patch_id: candidate.id,
        applied_at: new Date().toISOString(),
        git_commit: commitHash,
        trigger_signature: candidate.trigger_signature,
        before_score: gateDecision.before_score,
        after_score: gateDecision.after_score,
        description: candidate.title,
      },
      root
    );

    return { success: true, commitHash };
  } catch (err: unknown) {
    if (commitCreated) {
      try {
        execFileSync("git", ["reset", "--soft", "HEAD~1"], { cwd: root, stdio: "ignore" });
      } catch {
        // Best-effort commit rollback
      }
    }
    if (wroteFiles) {
      for (const [target, backup] of backups) {
        try {
          if (backup.existed) {
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, backup.data ?? Buffer.alloc(0));
          } else if (existsSync(target)) {
            try {
              rmSync(target);
            } catch (err2: unknown) {
              if (!isMissingPathError(err2)) throw err2;
            }
          }
        } catch {
          // Best-effort restore
        }
      }
    }
    if (committedPaths.length > 0) {
      try {
        execFileSync("git", ["reset", "--", ...committedPaths], { cwd: root, stdio: "ignore" });
      } catch {
        // Index cleanup best effort
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, error: message };
  }
}
