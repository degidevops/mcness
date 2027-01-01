import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionAdapter } from "../../core/adapters/contract.ts";

export interface PiSessionAdapterOptions {
  sessionsRoot?: string;
  projectRoot?: string;
}

function walkJsonl(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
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

export interface PiSessionAdapter extends SessionAdapter {
  readonly sessionsRoot: string;
  readonly swarmTeamsRoot: string;
}

export function createPiSessionAdapter(options: PiSessionAdapterOptions = {}): PiSessionAdapter {
  const sessionsRoot =
    options.sessionsRoot ?? process.env.MCNESS_SESSIONS_DIR ?? join(homedir(), ".pi", "agent", "sessions");
  const projectRoot = options.projectRoot ?? process.cwd();
  const swarmTeamsRoot = join(projectRoot, ".pi", "swarm", "teams");
  return {
    name: "pi-sessions",
    sessionsRoot,
    swarmTeamsRoot,
    listSessionFiles(): string[] {
      const files: string[] = [];
      walkJsonl(sessionsRoot, files);
      walkJsonl(swarmTeamsRoot, files);
      return files.filter((file) => file.endsWith(".jsonl")).sort();
    },
  };
}
