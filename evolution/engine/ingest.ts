import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { validateEntry, type SignalEntry } from "../ledger/core.ts";

const CURSOR_NAME = "ledger";
const MAX_LINE_BYTES = 64 * 1024;
const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{16,}|nvapi-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

export interface IngestResult {
  read: number;
  inserted: number;
  duplicates: number;
  skipped: number;
  offset: number;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonicalValue(record[key])]));
  }
  return value;
}

export function signalHash(entry: SignalEntry): string {
  const canonical = [
    entry.ts,
    entry.type,
    entry.session_id,
    entry.entry_ref ?? "",
    entry.task_ref ?? "",
    entry.signature,
    JSON.stringify(canonicalValue(entry.detail)),
  ].join("|");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

async function readCursor(db: SqliteDatabase, name: string): Promise<number> {
  const row = await db.get<{ offset: number }>("SELECT offset FROM mcness_cursor WHERE name = ?", name);
  return row?.offset ?? 0;
}

export async function ingestLedger(
  db: SqliteDatabase,
  ledgerPath: string,
  now: () => number = Date.now
): Promise<IngestResult> {
  if (!existsSync(ledgerPath)) {
    return { read: 0, inserted: 0, duplicates: 0, skipped: 0, offset: 0 };
  }
  const size = statSync(ledgerPath).size;
  const buffer = readFileSync(ledgerPath);
  const cursor = await readCursor(db, CURSOR_NAME);
  const start = cursor > size ? 0 : cursor;
  const fresh = buffer.subarray(start);
  const lastNewline = fresh.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    return { read: 0, inserted: 0, duplicates: 0, skipped: 0, offset: start };
  }
  const complete = fresh.subarray(0, lastNewline + 1);
  const lines = complete
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const newOffset = start + complete.length;
  const iso = new Date(now()).toISOString();

  return db.transaction(async (tx) => {
    let read = 0;
    let inserted = 0;
    let duplicates = 0;
    let skipped = 0;
    for (const line of lines) {
      read += 1;
      const check = validateEntry(line);
      if (!check.ok || Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES || SECRET_PATTERN.test(line)) {
        skipped += 1;
        continue;
      }
      const entry = JSON.parse(line) as SignalEntry;
      const sig = signalHash(entry);
      const changes = await tx.runCounted(
        `INSERT OR IGNORE INTO mcness_signals (sig, signature, ts, type, session_id, entry_ref, task_ref, detail, swarm, ingested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sig,
        entry.signature,
        entry.ts,
        entry.type,
        entry.session_id,
        entry.entry_ref,
        entry.task_ref,
        JSON.stringify(entry.detail),
        entry.swarm ? JSON.stringify(entry.swarm) : null,
        iso
      );
      if (changes > 0) inserted += 1;
      else duplicates += 1;
    }
    await tx.run(
      `INSERT INTO mcness_cursor (name, offset, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET offset = excluded.offset, updated_at = excluded.updated_at`,
      CURSOR_NAME,
      newOffset,
      iso
    );
    return { read, inserted, duplicates, skipped, offset: newOffset };
  });
}
