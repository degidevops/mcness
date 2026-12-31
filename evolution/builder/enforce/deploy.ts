import { existsSync, mkdirSync, cpSync, writeFileSync, appendFileSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import type { CandidateProposal } from "../strategy/propose.ts";
import { getMcnessHomeDir } from "../ledger-path.ts";
import { resolveSafePath } from "../path-safety.ts";
import { validateCandidatePolicy } from "./admit.ts";
import { validateProposalArtifacts } from "./validate-artifact.ts";

export interface DeployResult {
  deployed: boolean;
  deployed_artifacts: Array<{
    type: "skill" | "extension" | "rule" | "agent";
    path: string;
    target: string;
    action: "create" | "modify" | "delete";
  }>;
  dstack_sync?: { synced: boolean; error?: string };
  notification_file?: string;
  reasons: string[];
}

interface Mutation {
  target: string;
  existed: boolean;
  data?: Buffer;
}

function safeArtifactName(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) && name !== "." && name !== "..";
}

export function resolveDstackRoot(cwd: string = process.cwd()): string | null {
  if (process.env.MCNESS_DSTACK_ROOT) {
    return existsSync(process.env.MCNESS_DSTACK_ROOT) ? process.env.MCNESS_DSTACK_ROOT : null;
  }
  const candidateParent = join(cwd, "..", "..");
  if (existsSync(join(candidateParent, "skills")) && existsSync(join(candidateParent, "scripts", "sync.sh"))) {
    return candidateParent;
  }
  const defaultPath = join(homedir(), "project", "dstack");
  if (existsSync(join(defaultPath, "skills")) && existsSync(join(defaultPath, "scripts", "sync.sh"))) {
    return defaultPath;
  }
  return null;
}

export function getPiAgentRoot(): string {
  if (process.env.MCNESS_PI_AGENT_ROOT) {
    return process.env.MCNESS_PI_AGENT_ROOT;
  }
  return join(homedir(), ".pi", "agent");
}

export function broadcastNotification(notice: { type: string; title: string; details: string; patch_id?: string }): string {
  const notifyDir = getMcnessHomeDir();
  if (!existsSync(notifyDir)) {
    mkdirSync(notifyDir, { recursive: true });
  }
  const notifyFile = join(notifyDir, "notifications.jsonl");
  const entry = { ts: new Date().toISOString(), ...notice };
  appendFileSync(notifyFile, JSON.stringify(entry) + "\n", "utf8");
  return notifyFile;
}

function recordUtilityArtifacts(
  root: string,
  artifacts: Array<{
    type: "skill" | "extension" | "rule" | "agent";
    path: string;
    target: string;
    action: "create" | "modify" | "delete";
  }>
): void {
  const regPath = join(root, "evolution", "reports", "utility-registry.json");
  let records: Array<Record<string, unknown>> = [];
  if (existsSync(regPath)) {
    try {
      const parsed = JSON.parse(readFileSync(regPath, "utf8"));
      if (Array.isArray(parsed)) records = parsed;
    } catch {
      records = [];
    }
  }
  const now = new Date().toISOString();
  for (const artifact of artifacts) {
    if (artifact.type !== "skill" && artifact.type !== "extension") continue;
    const match = artifact.path.match(/\/(?:skills|extensions)\/([^/]+)/);
    if (!match || !safeArtifactName(match[1])) continue;
    const id = match[1];
    if (records.some((r) => r.artifact_id === id && r.type === artifact.type)) continue;
    records.push({
      artifact_id: id,
      type: artifact.type,
      installed_at: now,
      invocations: 0,
      regressions_attributed: 0,
      status: "active",
    });
  }
  mkdirSync(dirname(regPath), { recursive: true });
  writeFileSync(regPath, JSON.stringify(records, null, 2) + "\n", "utf8");
}

export interface MirrorResult {
  success: boolean;
  changed_paths: string[];
  reasons: string[];
}

interface DstackMirrorTarget {
  relTarget: string;
  name: string;
  type: "skill" | "extension" | "agent";
}

function resolveDstackMirrorTarget(changePath: string): DstackMirrorTarget | null {
  const skillMatch = changePath.match(/(?:evolution\/artifacts\/)?skills\/([^/]+)\/SKILL\.md$/);
  if (skillMatch) {
    const name = skillMatch[1];
    if (!safeArtifactName(name)) return null;
    return { relTarget: join("skills", name, "SKILL.md").replace(/\\/g, "/"), name, type: "skill" };
  }
  const extMatch = changePath.match(/(?:evolution\/artifacts\/)?extensions\/([^/]+)\/(.+)$/);
  if (extMatch) {
    const name = extMatch[1];
    const fileName = extMatch[2].split("/").pop() || "index.ts";
    if (!safeArtifactName(name) || !safeArtifactName(fileName)) return null;
    return {
      relTarget: join("harnesses", "pi", "extensions", name, fileName).replace(/\\/g, "/"),
      name,
      type: "extension",
    };
  }
  const agentMatch = changePath.match(/(?:evolution\/artifacts\/|\.pi\/)?agents\/([^/]+)$/);
  if (agentMatch) {
    const fileName = agentMatch[1];
    if (!safeArtifactName(fileName) || !fileName.endsWith(".md")) return null;
    return { relTarget: join("agents", fileName).replace(/\\/g, "/"), name: fileName, type: "agent" };
  }
  return null;
}

export function mirrorCandidateToDstack(
  candidate: CandidateProposal,
  dstackRoot: string,
  root: string = process.cwd()
): MirrorResult {
  const reasons = [...validateCandidatePolicy(candidate), ...validateProposalArtifacts(candidate).reasons];
  if (reasons.length > 0) {
    return { success: false, changed_paths: [], reasons };
  }
  if (!existsSync(dstackRoot)) {
    return { success: false, changed_paths: [], reasons: [`Dstack root does not exist: ${dstackRoot}`] };
  }
  const changedPaths: string[] = [];
  const mutations: Mutation[] = [];
  const backup = (target: string): void => {
    if (mutations.some((m) => m.target === target)) return;
    mutations.push({
      target,
      existed: existsSync(target),
      data: existsSync(target) ? readFileSync(target) : undefined,
    });
  };
  const restoreAll = (): void => {
    for (const mutation of [...mutations].reverse()) {
      try {
        if (mutation.existed) {
          mkdirSync(dirname(mutation.target), { recursive: true });
          writeFileSync(mutation.target, mutation.data ?? Buffer.alloc(0));
        } else if (existsSync(mutation.target)) {
          rmSync(mutation.target, { force: true });
        }
      } catch {
        // Best-effort rollback
      }
    }
  };

  for (const change of candidate.changes) {
    const targetInfo = resolveDstackMirrorTarget(change.path);
    if (!targetInfo) continue;
    const dest = resolveSafePath(dstackRoot, targetInfo.relTarget);
    if (!dest) {
      reasons.push(`Unsafe dstack mirror target rejected: ${targetInfo.relTarget}`);
      break;
    }
    if (change.action === "delete") {
      if (!existsSync(dest)) continue;
      backup(dest);
      rmSync(dest, { force: true });
      changedPaths.push(targetInfo.relTarget);
      continue;
    }
    backup(dest);
    try {
      mkdirSync(dirname(dest), { recursive: true });
      if (change.content !== undefined) {
        writeFileSync(dest, change.content, "utf8");
      } else {
        const source = resolveSafePath(root, change.path);
        if (!source || !existsSync(source)) throw new Error(`Source file not found: ${change.path}`);
        cpSync(source, dest);
      }
      changedPaths.push(targetInfo.relTarget);
    } catch (err: unknown) {
      reasons.push(`Failed to mirror ${change.path}: ${err instanceof Error ? err.message : String(err)}`);
      break;
    }
  }

  if (reasons.length > 0) {
    restoreAll();
    return { success: false, changed_paths: [], reasons };
  }
  return { success: true, changed_paths: [...new Set(changedPaths)], reasons: [] };
}

export function deployCandidate(
  candidate: CandidateProposal,
  piAgentRoot: string = getPiAgentRoot(),
  root: string = process.cwd(),
  recordUtility: boolean = false,
  options: { mirrorDstack?: boolean } = {}
): DeployResult {
  const policyReasons = [...validateCandidatePolicy(candidate), ...validateProposalArtifacts(candidate).reasons];
  if (policyReasons.length > 0) {
    return { deployed: false, deployed_artifacts: [], reasons: policyReasons };
  }
  const deployedArtifacts: Array<{
    type: "skill" | "extension" | "rule" | "agent";
    path: string;
    target: string;
    action: "create" | "modify" | "delete";
  }> = [];
  const reasons: string[] = [];
  const mutations: Mutation[] = [];
  const seenTargets = new Set<string>();

  const backupTarget = (target: string): void => {
    if (seenTargets.has(target)) return;
    seenTargets.add(target);
    mutations.push({
      target,
      existed: existsSync(target),
      data: existsSync(target) ? readFileSync(target) : undefined,
    });
  };
  const restoreAll = (): void => {
    for (const m of [...mutations].reverse()) {
      try {
        if (m.existed) {
          mkdirSync(dirname(m.target), { recursive: true });
          writeFileSync(m.target, m.data ?? Buffer.alloc(0));
        } else if (existsSync(m.target)) {
          rmSync(m.target, { force: true });
        }
      } catch {
        // Best-effort rollback
      }
    }
  };
  const writeArtifact = (target: string, change: CandidateProposal["changes"][number]): void => {
    backupTarget(target);
    mkdirSync(dirname(target), { recursive: true });
    if (change.content !== undefined) {
      writeFileSync(target, change.content, "utf8");
    } else {
      const source = resolveSafePath(root, change.path);
      if (!source || !existsSync(source)) throw new Error(`Source file not found: ${change.path}`);
      cpSync(source, target);
    }
  };

  for (const change of candidate.changes) {
    if (!resolveSafePath(root, change.path) && change.action !== "delete") {
      reasons.push(`Unsafe artifact path rejected: ${change.path}`);
      continue;
    }
    const skillMatch = change.path.match(/(?:evolution\/artifacts\/)?skills\/([^/]+)\/SKILL\.md$/);
    if (skillMatch) {
      const skillName = skillMatch[1];
      if (!safeArtifactName(skillName)) {
        reasons.push(`Unsafe skill name rejected: ${skillName}`);
        continue;
      }
      const target = resolveSafePath(piAgentRoot, join("skills", skillName, "SKILL.md"));
      if (!target) {
        reasons.push(`Unsafe skill target rejected: ${skillName}`);
        continue;
      }
      try {
        if (change.action === "delete") {
          backupTarget(target);
          rmSync(target, { force: true });
        } else {
          writeArtifact(target, change);
        }
        deployedArtifacts.push({ type: "skill", path: change.path, target, action: change.action });
      } catch (err: unknown) {
        reasons.push(`Failed to deploy skill ${skillName}: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    const extMatch = change.path.match(/(?:evolution\/artifacts\/)?extensions\/([^/]+)\/(.+)$/);
    if (extMatch) {
      const extName = extMatch[1];
      const fileName = extMatch[2];
      if (!safeArtifactName(extName) || !resolveSafePath(piAgentRoot, join("extensions", extName, fileName))) {
        reasons.push(`Unsafe extension artifact rejected: ${change.path}`);
        continue;
      }
      const target = resolveSafePath(piAgentRoot, join("extensions", extName, fileName));
      if (!target) continue;
      try {
        if (change.action === "delete") {
          backupTarget(target);
          rmSync(target, { force: true });
        } else {
          writeArtifact(target, change);
        }
        deployedArtifacts.push({ type: "extension", path: change.path, target, action: change.action });
      } catch (err: unknown) {
        reasons.push(`Failed to deploy extension ${extName}: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    const agentMatch = change.path.match(/(?:evolution\/artifacts\/|\.pi\/)?agents\/([^/]+)$/);
    if (agentMatch) {
      const agentFileName = agentMatch[1];
      if (!safeArtifactName(agentFileName) || !agentFileName.endsWith(".md")) {
        reasons.push(`Unsafe or non-Markdown agent name rejected: ${agentFileName}`);
        continue;
      }
      const target = resolveSafePath(piAgentRoot, join("agents", agentFileName));
      if (!target) {
        reasons.push(`Unsafe agent target rejected: ${agentFileName}`);
        continue;
      }
      try {
        if (change.action === "delete") {
          backupTarget(target);
          rmSync(target, { force: true });
        } else {
          writeArtifact(target, change);
        }
        deployedArtifacts.push({ type: "agent", path: change.path, target, action: change.action });
      } catch (err: unknown) {
        reasons.push(`Failed to deploy agent spec ${agentFileName}: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    if (change.path === "AGENTS.md") {
      deployedArtifacts.push({
        type: "rule",
        path: change.path,
        target: "mcness/AGENTS.md",
        action: change.action,
      });
    }
  }

  let dstackSyncResult: { synced: boolean; error?: string } | undefined;
  const dstackRoot = options.mirrorDstack === false ? null : resolveDstackRoot(root);
  if (dstackRoot && deployedArtifacts.length > 0) {
    try {
      for (const artifact of deployedArtifacts) {
        if (artifact.type === "rule") continue;
        const match = artifact.path.match(/(?:evolution\/artifacts\/)?(?:skills|extensions|agents)\/([^/]+)/);
        if (!match) continue;
        const name = match[1];
        if (!safeArtifactName(name)) throw new Error(`Unsafe dstack artifact name: ${name}`);
        let relTarget: string;
        if (artifact.type === "skill") relTarget = join("skills", name, "SKILL.md");
        else if (artifact.type === "extension") relTarget = join("harnesses", "pi", "extensions", name, artifact.path.split("/").pop() || "index.ts");
        else relTarget = join("agents", artifact.path.split("/").pop() || name);
        const dest = resolveSafePath(dstackRoot, relTarget);
        if (!dest) throw new Error(`Unsafe dstack target: ${relTarget}`);
        backupTarget(dest);
        if (artifact.action === "delete") {
          rmSync(dest, { force: true });
          continue;
        }
        if (!existsSync(artifact.target)) {
          throw new Error(`Deployed artifact missing for dstack mirror: ${artifact.target}`);
        }
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(artifact.target, dest);
      }
      const syncScript = join(dstackRoot, "scripts", "sync.sh");
      if (existsSync(syncScript)) {
        execFileSync(syncScript, ["--harness", "pi"], {
          cwd: dstackRoot,
          stdio: "ignore",
          env: { ...process.env, PI_AGENT_DIR: piAgentRoot },
        });
      }
      dstackSyncResult = { synced: true };
    } catch (syncErr: unknown) {
      const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
      dstackSyncResult = { synced: false, error: msg };
      reasons.push(`dstack sync failed: ${msg}`);
    }
  }

  if (reasons.length > 0) {
    restoreAll();
    return { deployed: false, deployed_artifacts: [], dstack_sync: dstackSyncResult, reasons };
  }

  const utilityRegPath = join(root, "evolution", "reports", "utility-registry.json");
  let utilitySnapshot: { existed: boolean; data?: Buffer } | null = null;
  if (recordUtility && deployedArtifacts.length > 0) {
    utilitySnapshot = {
      existed: existsSync(utilityRegPath),
      data: existsSync(utilityRegPath) ? readFileSync(utilityRegPath) : undefined,
    };
    try {
      recordUtilityArtifacts(root, deployedArtifacts);
    } catch (err: unknown) {
      reasons.push(`Utility registry update failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let notifyPath: string | undefined;
  if (reasons.length === 0 && deployedArtifacts.length > 0) {
    try {
      notifyPath = broadcastNotification({
        type: "artifact_deployed",
        title: `Evolved Artifact Deployed: ${candidate.title}`,
        details: `Deployed ${deployedArtifacts.length} artifact(s) for signature ${candidate.trigger_signature}`,
        patch_id: candidate.id,
      });
    } catch (err: unknown) {
      reasons.push(`Notification failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (reasons.length > 0) {
    restoreAll();
    if (utilitySnapshot) {
      try {
        if (utilitySnapshot.existed) {
          mkdirSync(dirname(utilityRegPath), { recursive: true });
          writeFileSync(utilityRegPath, utilitySnapshot.data ?? Buffer.alloc(0));
        } else if (existsSync(utilityRegPath)) {
          rmSync(utilityRegPath, { force: true });
        }
      } catch {
        // Best-effort registry rollback
      }
    }
    return { deployed: false, deployed_artifacts: [], dstack_sync: dstackSyncResult, reasons };
  }

  return {
    deployed: deployedArtifacts.length > 0,
    deployed_artifacts: deployedArtifacts,
    dstack_sync: dstackSyncResult,
    notification_file: notifyPath,
    reasons,
  };
}
