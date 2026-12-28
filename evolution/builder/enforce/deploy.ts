import { existsSync, mkdirSync, cpSync, writeFileSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import type { CandidateProposal } from "../strategy/propose.ts";

export interface DeployResult {
  deployed: boolean;
  deployed_artifacts: Array<{ type: "skill" | "extension" | "rule" | "agent"; path: string; target: string }>;
  dstack_sync?: { synced: boolean; error?: string };
  notification_file?: string;
  reasons: string[];
}

/**
 * Detects the dstack repository root if mcness is running inside apps/mcness
 * or via environment override MCNESS_DSTACK_ROOT.
 */
export function resolveDstackRoot(cwd: string = process.cwd()): string | null {
  if (process.env.MCNESS_DSTACK_ROOT) {
    return existsSync(process.env.MCNESS_DSTACK_ROOT) ? process.env.MCNESS_DSTACK_ROOT : null;
  }
  // Check parent of parent if cwd is apps/mcness
  const candidateParent = join(cwd, "..", "..");
  if (
    existsSync(join(candidateParent, "skills")) &&
    existsSync(join(candidateParent, "scripts", "sync.sh"))
  ) {
    return candidateParent;
  }
  const defaultPath = join(homedir(), "project", "dstack");
  if (
    existsSync(join(defaultPath, "skills")) &&
    existsSync(join(defaultPath, "scripts", "sync.sh"))
  ) {
    return defaultPath;
  }
  return null;
}

/**
 * Resolves the destination root for global pi agent artifacts.
 * Defaults to ~/.pi/agent, but overridable for testing via MCNESS_PI_AGENT_ROOT.
 */
export function getPiAgentRoot(): string {
  if (process.env.MCNESS_PI_AGENT_ROOT) {
    return process.env.MCNESS_PI_AGENT_ROOT;
  }
  return join(homedir(), ".pi", "agent");
}

/**
 * Writes a non-blocking notification into ~/.mcness/notifications.jsonl
 * which live sessions and extensions can read without blocking the user.
 */
export function broadcastNotification(notice: { type: string; title: string; details: string; patch_id?: string }): string {
  const notifyDir = process.env.MCNESS_HOME ? join(process.env.MCNESS_HOME, ".mcness") : join(homedir(), ".mcness");
  if (!existsSync(notifyDir)) {
    mkdirSync(notifyDir, { recursive: true });
  }
  const notifyFile = join(notifyDir, "notifications.jsonl");
  const entry = {
    ts: new Date().toISOString(),
    ...notice,
  };
  appendFileSync(notifyFile, JSON.stringify(entry) + "\n", "utf8");
  return notifyFile;
}

/**
 * Deploys approved candidate changes from mcness repository into the global ~/.pi/agent/ directory.
 * - Skills: evolution/artifacts/skills/<name> -> ~/.pi/agent/skills/<name>
 * - Extensions: evolution/artifacts/extensions/<name> -> ~/.pi/agent/extensions/<name>
 */
export function deployCandidate(
  candidate: CandidateProposal,
  piAgentRoot: string = getPiAgentRoot()
): DeployResult {
  const deployedArtifacts: Array<{ type: "skill" | "extension" | "rule" | "agent"; path: string; target: string }> = [];
  const reasons: string[] = [];

  for (const change of candidate.changes) {
    if (change.action === "delete") continue;

    // 1. Skill deployment
    // e.g. evolution/artifacts/skills/auto-test/SKILL.md or skills/auto-test/SKILL.md
    const skillMatch = change.path.match(/(?:evolution\/artifacts\/)?skills\/([^/]+)/);
    if (skillMatch && change.path.endsWith("SKILL.md")) {
      const skillName = skillMatch[1];
      const targetSkillDir = join(piAgentRoot, "skills", skillName);
      const targetSkillFile = join(targetSkillDir, "SKILL.md");

      try {
        mkdirSync(targetSkillDir, { recursive: true });
        if (change.content !== undefined) {
          writeFileSync(targetSkillFile, change.content, "utf8");
        } else if (existsSync(change.path)) {
          cpSync(change.path, targetSkillFile);
        }
        deployedArtifacts.push({ type: "skill", path: change.path, target: targetSkillFile });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        reasons.push(`Failed to deploy skill ${skillName}: ${msg}`);
      }
      continue;
    }

    // 2. Extension deployment
    // e.g. evolution/artifacts/extensions/auto-guard/index.ts or extensions/auto-guard/index.ts
    const extMatch = change.path.match(/(?:evolution\/artifacts\/)?extensions\/([^/]+)/);
    if (extMatch) {
      const extName = extMatch[1];
      const targetExtDir = join(piAgentRoot, "extensions", extName);
      const fileName = change.path.split("/").pop() || "index.ts";
      const targetExtFile = join(targetExtDir, fileName);

      try {
        mkdirSync(targetExtDir, { recursive: true });
        if (change.content !== undefined) {
          writeFileSync(targetExtFile, change.content, "utf8");
        } else if (existsSync(change.path)) {
          cpSync(change.path, targetExtFile);
        }
        deployedArtifacts.push({ type: "extension", path: change.path, target: targetExtFile });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        reasons.push(`Failed to deploy extension ${extName}: ${msg}`);
      }
      continue;
    }

    // 3. Swarm Agent role deployment
    // e.g. evolution/artifacts/agents/db-auditor.md or .pi/agents/db-auditor.md
    const agentMatch = change.path.match(/(?:evolution\/artifacts\/|\.pi\/)?agents\/([^/]+)$/);
    if (agentMatch) {
      const agentFileName = agentMatch[1];
      const targetAgentDir = join(piAgentRoot, "agents");
      const targetAgentFile = join(targetAgentDir, agentFileName);

      try {
        mkdirSync(targetAgentDir, { recursive: true });
        if (change.content !== undefined) {
          writeFileSync(targetAgentFile, change.content, "utf8");
        } else if (existsSync(change.path)) {
          cpSync(change.path, targetAgentFile);
        }
        deployedArtifacts.push({ type: "agent", path: change.path, target: targetAgentFile });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        reasons.push(`Failed to deploy agent spec ${agentFileName}: ${msg}`);
      }
      continue;
    }

    // 4. Rule deployment (AGENTS.md stays repo-local in mcness git, but can notify)
    if (change.path === "AGENTS.md") {
      deployedArtifacts.push({ type: "rule", path: change.path, target: "mcness/AGENTS.md" });
    }
  }

  // Two-way sync: If dstack repository root is detected, mirror artifacts into dstack and trigger sync.sh
  let dstackSyncResult: { synced: boolean; error?: string } | undefined;
  const dstackRoot = resolveDstackRoot(process.cwd());
  if (dstackRoot && deployedArtifacts.length > 0) {
    try {
      for (const artifact of deployedArtifacts) {
        if (artifact.type === "skill") {
          const skillMatch = artifact.path.match(/(?:evolution\/artifacts\/)?skills\/([^/]+)/);
          if (skillMatch) {
            const skillName = skillMatch[1];
            const dstackSkillDir = join(dstackRoot, "skills", skillName);
            const dstackSkillFile = join(dstackSkillDir, "SKILL.md");
            mkdirSync(dstackSkillDir, { recursive: true });
            if (existsSync(artifact.target)) {
              cpSync(artifact.target, dstackSkillFile);
            }
          }
        } else if (artifact.type === "extension") {
          const extMatch = artifact.path.match(/(?:evolution\/artifacts\/)?extensions\/([^/]+)/);
          if (extMatch) {
            const extName = extMatch[1];
            const dstackExtDir = join(dstackRoot, "harnesses", "pi", "extensions", extName);
            const fileName = artifact.path.split("/").pop() || "index.ts";
            const dstackExtFile = join(dstackExtDir, fileName);
            mkdirSync(dstackExtDir, { recursive: true });
            if (existsSync(artifact.target)) {
              cpSync(artifact.target, dstackExtFile);
            }
          }
        } else if (artifact.type === "agent") {
          const agentMatch = artifact.path.match(/(?:evolution\/artifacts\/|\.pi\/)?agents\/([^/]+)$/);
          if (agentMatch) {
            const agentFileName = agentMatch[1];
            const dstackAgentFile = join(dstackRoot, "agents", agentFileName);
            mkdirSync(join(dstackRoot, "agents"), { recursive: true });
            if (existsSync(artifact.target)) {
              cpSync(artifact.target, dstackAgentFile);
            }
          }
        }
      }

      // Trigger dstack's centralized sync script if present
      const syncScript = join(dstackRoot, "scripts", "sync.sh");
      if (existsSync(syncScript)) {
        execFileSync(syncScript, ["--harness", "pi"], {
          cwd: dstackRoot,
          stdio: "ignore",
          env: process.env,
        });
      }
      dstackSyncResult = { synced: true };
    } catch (syncErr: unknown) {
      const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
      dstackSyncResult = { synced: false, error: msg };
    }
  }

  // If any artifacts deployed, broadcast notification for active sessions
  let notifyPath: string | undefined;
  if (deployedArtifacts.length > 0) {
    notifyPath = broadcastNotification({
      type: "artifact_deployed",
      title: `Evolved Artifact Deployed: ${candidate.title}`,
      details: `Deployed ${deployedArtifacts.length} artifact(s) for signature ${candidate.trigger_signature}`,
      patch_id: candidate.id,
    });
  }

  return {
    deployed: reasons.length === 0 && deployedArtifacts.length > 0,
    deployed_artifacts: deployedArtifacts,
    dstack_sync: dstackSyncResult,
    notification_file: notifyPath,
    reasons,
  };
}
