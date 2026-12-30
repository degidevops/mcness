import { dirname, join } from "node:path";
import { homedir } from "node:os";

/**
 * Resolves the ledger path for mcness.
 * Priority:
 * 1. MCNESS_LEDGER_PATH env var (if explicitly set)
 * 2. If MCNESS_LOCAL_LEDGER === "1", local repo path: <root>/evolution/ledger/signals.jsonl
 * 3. Default (global): ~/.mcness/signals.jsonl
 */
export function getLedgerPath(root: string = process.cwd()): string {
  if (process.env.MCNESS_LEDGER_PATH) {
    return process.env.MCNESS_LEDGER_PATH;
  }
  if (process.env.MCNESS_LOCAL_LEDGER === "1") {
    return join(root, "evolution", "ledger", "signals.jsonl");
  }
  return join(getMcnessHomeDir(root), "signals.jsonl");
}

export function getMcnessHomeDir(root: string = process.cwd()): string {
  if (process.env.MCNESS_HOME) {
    return join(process.env.MCNESS_HOME, ".mcness");
  }
  return join(homedir(), ".mcness");
}

export function getReflectStatePath(root: string = process.cwd()): string {
  if (process.env.MCNESS_REFLECT_STATE_PATH) {
    return process.env.MCNESS_REFLECT_STATE_PATH;
  }
  const ledgerPath = process.env.MCNESS_LEDGER_PATH ?? getLedgerPath(root);
  if (process.env.MCNESS_LOCAL_LEDGER === "1" && !process.env.MCNESS_LEDGER_PATH) {
    return join(root, "evolution", "builder", "reflect-state.json");
  }
  return join(dirname(ledgerPath), "reflect-state.json");
}
