import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ArtifactAdapter, ArtifactDescriptor } from "../../core/adapters/contract.ts";
import { parseRoleMarkdown, type SwarmRoleSpec } from "../../core/swarm/roles.ts";

export interface PiArtifactAdapterOptions {
  agentHome?: string;
  projectRoot?: string;
}

export interface PiArtifactAdapter extends ArtifactAdapter {
  readonly agentHome: string;
  listRoles(): SwarmRoleSpec[];
}

function listDir(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() || entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export function createPiArtifactAdapter(options: PiArtifactAdapterOptions = {}): PiArtifactAdapter {
  const agentHome = options.agentHome ?? join(homedir(), ".pi", "agent");
  return {
    name: "pi-artifacts",
    agentHome,
    listArtifacts(): ArtifactDescriptor[] {
      const artifacts: ArtifactDescriptor[] = [];
      for (const name of listDir(join(agentHome, "skills"))) {
        const path = join(agentHome, "skills", name, "SKILL.md");
        if (existsSync(path)) artifacts.push({ kind: "skill", name, path });
      }
      for (const name of listDir(join(agentHome, "agents"))) {
        if (!name.endsWith(".md")) continue;
        artifacts.push({ kind: "agent", name: name.slice(0, -3), path: join(agentHome, "agents", name) });
      }
      for (const name of listDir(join(agentHome, "extensions"))) {
        artifacts.push({ kind: "extension", name, path: join(agentHome, "extensions", name) });
      }
      return artifacts;
    },
    listRoles(): SwarmRoleSpec[] {
      const dir = join(agentHome, "agents");
      const roles: SwarmRoleSpec[] = [];
      if (!existsSync(dir)) return roles;
      for (const name of listDir(dir)) {
        if (!name.endsWith(".md")) continue;
        const path = join(dir, name);
        const text = readFileContent(path);
        if (!text) continue;
        const role = parseRoleMarkdown(text);
        if (role) roles.push({ ...role, source: "user", filePath: path });
      }
      return roles;
    },
  };
}

function readFileContent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

