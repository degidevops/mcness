import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type SpoolAction = "approve" | "reject" | "stop";

export interface SpoolRequest {
  id: string;
  action: SpoolAction;
  payload: Record<string, unknown>;
  ts: string;
}

const ACTIONS: readonly SpoolAction[] = ["approve", "reject", "stop"];

function parseRequest(raw: string): SpoolRequest | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const { id, action, payload, ts } = record;
  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof action !== "string" || !ACTIONS.includes(action as SpoolAction)) return null;
  if (typeof ts !== "string") return null;
  const body = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  return { id, action: action as SpoolAction, payload: body, ts };
}

export function writeSpoolRequest(
  dir: string,
  action: SpoolAction,
  payload: Record<string, unknown> = {},
  now: () => number = Date.now
): SpoolRequest {
  mkdirSync(dir, { recursive: true });
  const request: SpoolRequest = { id: randomUUID(), action, payload, ts: new Date(now()).toISOString() };
  const final = join(dir, `${request.id}.json`);
  const temp = join(dir, `.${request.id}.tmp`);
  writeFileSync(temp, `${JSON.stringify(request)}\n`, "utf8");
  renameSync(temp, final);
  return request;
}

export interface SpoolDrain {
  requests: SpoolRequest[];
  invalid: string[];
}

export function drainSpool(dir: string): SpoolDrain {
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return { requests: [], invalid: [] };
  }
  const requests: SpoolRequest[] = [];
  const invalid: string[] = [];
  for (const name of entries.sort()) {
    const path = join(dir, name);
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const request = parseRequest(raw);
    unlinkSync(path);
    if (request) requests.push(request);
    else invalid.push(name);
  }
  return { requests, invalid };
}

export interface SpoolProcessResult {
  processed: SpoolRequest[];
  invalid: string[];
  failed: string[];
}

export async function processSpool(
  dir: string,
  handler: (request: SpoolRequest) => Promise<void> | void,
): Promise<SpoolProcessResult> {
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return { processed: [], invalid: [], failed: [] };
  }
  const processed: SpoolRequest[] = [];
  const invalid: string[] = [];
  const failed: string[] = [];
  for (const name of entries.sort()) {
    const path = join(dir, name);
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const request = parseRequest(raw);
    if (!request) {
      invalid.push(name);
      try {
        unlinkSync(path);
      } catch {
        // already removed
      }
      continue;
    }
    try {
      await handler(request);
    } catch {
      failed.push(name);
      continue;
    }
    processed.push(request);
    try {
      unlinkSync(path);
    } catch {
      // already removed
    }
  }
  return { processed, invalid, failed };
}
