import { homedir } from "node:os";
import { join } from "node:path";
import { createPiSessionAdapter } from "../../adapters/pi/sessions.ts";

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

export function createPiCliAdapter(options: PiCliAdapterOptions = {}): PiCliAdapter {
  const agentHome = options.agentHome ?? join(homedir(), ".pi", "agent");
  const sessions = createPiSessionAdapter({
    sessionsRoot: options.sessionsRoot,
    projectRoot: options.projectRoot,
  });
  return {
    name: "pi-cli",
    sessionsRoot: sessions.sessionsRoot,
    agentHome: () => agentHome,
    listSessionFiles: () => sessions.listSessionFiles(),
  };
}
