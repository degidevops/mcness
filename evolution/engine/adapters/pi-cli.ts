import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface PiCliAdapter {
  readonly name: "pi-cli";
  readonly sessionsRoot: string;
  listSessionFiles(): string[];
  agentHome(): string;
}

export interface PiCliAdapterOptions {
  sessionsRoot?: string;
  agentHome?: string;
  projectRoot?: string;
}

function walkJsonl(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkJsonl(full, out);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
  }
}

export function createPiCliAdapter(options: PiCliAdapterOptions = {}): PiCliAdapter {
  const sessionsRoot = options.sessionsRoot ?? process.env.MCNESS_SESSIONS_DIR ?? join(homedir(), ".pi", "agent", "sessions");
  const agentHome = options.agentHome ?? join(homedir(), ".pi", "agent");
  const projectRoot = options.projectRoot ?? process.cwd();

  return {
    name: "pi-cli",
    sessionsRoot,
    agentHome: () => agentHome,
    listSessionFiles(): string[] {
      const files: string[] = [];
      if (existsSync(sessionsRoot)) walkJsonl(sessionsRoot, files);
      const swarmRoot = join(projectRoot, ".pi", "swarm", "teams");
      if (existsSync(swarmRoot)) walkJsonl(swarmRoot, files);
      return files.filter((file) => file.endsWith(".jsonl")).sort();
    },
  };
}
