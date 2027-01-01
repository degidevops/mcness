import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { getMcnessHomeDir } from "../builder/ledger-path.ts";

const HOST_SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

export interface EnginePaths {
  home: string;
  dbPath: string;
  controlDir: string;
  ledgerPath: string;
  pidPath: string;
  logPath: string;
}

export function enginePaths(root: string = process.cwd()): EnginePaths {
  const home = getMcnessHomeDir(root);
  return {
    home,
    dbPath: process.env.MCNESS_DB_PATH ?? join(home, "engine.sqlite"),
    controlDir: process.env.MCNESS_CONTROL_DIR ?? join(home, "control"),
    ledgerPath: process.env.MCNESS_LEDGER_PATH ?? join(home, "signals.jsonl"),
    pidPath: join(root, ".mcness-run", "daemon.pid"),
    logPath: join(root, ".mcness-run", "daemon.log"),
  };
}

async function applyHostSchema(db: SqliteDatabase): Promise<void> {
  await db.exec(HOST_SCHEMA);
}

export interface EngineWriter {
  db: SqliteDatabase;
  paths: EnginePaths;
  close(): Promise<void>;
}

export async function openEngineWriter(paths: EnginePaths = enginePaths()): Promise<EngineWriter> {
  mkdirSync(dirname(paths.dbPath), { recursive: true });
  const db = await openNodeSqliteDatabase(paths.dbPath);
  await applyHostSchema(db);
  return { db, paths, close: () => db.close() };
}

export interface EngineViewer {
  db: SqliteDatabase;
  paths: EnginePaths;
  close(): Promise<void>;
}

export async function openEngineViewer(paths: EnginePaths = enginePaths()): Promise<EngineViewer> {
  const db = await openNodeSqliteDatabase(paths.dbPath, { mode: "read-only" });
  return { db, paths, close: () => db.close() };
}

export async function openDurableStorage(db: SqliteDatabase): Promise<SqliteStorage> {
  return SqliteStorage.open(db);
}
