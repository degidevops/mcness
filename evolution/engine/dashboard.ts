import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { enginePaths, openEngineViewer, type EnginePaths } from "./storage.ts";
import { daemonRunning } from "./daemon.ts";
import { writeSpoolRequest, type SpoolAction } from "./spool.ts";

export interface ApprovalRow {
  id: string;
  kind: string;
  status: string;
  payload: string;
  created_at: string;
  decided_at: string | null;
  decision: string | null;
}

export interface DashboardState {
  daemon: { running: boolean; pid: number | null; heartbeat: string | null; ticks: number };
  counts: { signals: number; pending: number; decided: number };
  approvals: ApprovalRow[];
  recentSignals: { ts: string; type: string; signature: string; session_id: string }[];
}

const EMPTY_STATE: DashboardState = {
  daemon: { running: false, pid: null, heartbeat: null, ticks: 0 },
  counts: { signals: 0, pending: 0, decided: 0 },
  approvals: [],
  recentSignals: [],
};

export async function collectState(paths: EnginePaths): Promise<DashboardState> {
  const running = daemonRunning(paths.pidPath);
  if (!existsSync(paths.dbPath)) {
    return { ...EMPTY_STATE, daemon: { running: Boolean(running), pid: running?.pid ?? null, heartbeat: null, ticks: 0 } };
  }
  const viewer = await openEngineViewer(paths);
  try {
    const meta = await viewer.db.all<{ key: string; value: string }>(
      "SELECT key, value FROM mcness_meta WHERE key IN ('daemon:heartbeat', 'daemon:ticks')"
    );
    const metaMap = new Map(meta.map((row) => [row.key, row.value]));
    const total = await viewer.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM mcness_signals");
    const pending = await viewer.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM mcness_approvals WHERE status = 'pending'");
    const decided = await viewer.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM mcness_approvals WHERE status != 'pending'");
    const approvals = await viewer.db.all<ApprovalRow>(
      "SELECT id, kind, status, payload, created_at, decided_at, decision FROM mcness_approvals ORDER BY created_at DESC LIMIT 50"
    );
    const recentSignals = await viewer.db.all<{ ts: string; type: string; signature: string; session_id: string }>(
      "SELECT ts, type, signature, session_id FROM mcness_signals ORDER BY ts DESC LIMIT 50"
    );
    return {
      daemon: {
        running: Boolean(running),
        pid: running?.pid ?? null,
        heartbeat: metaMap.get("daemon:heartbeat") ?? null,
        ticks: Number(metaMap.get("daemon:ticks") ?? "0"),
      },
      counts: { signals: total?.n ?? 0, pending: pending?.n ?? 0, decided: decided?.n ?? 0 },
      approvals,
      recentSignals,
    };
  } finally {
    await viewer.close();
  }
}

function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderStateHtml(state: DashboardState): string {
  const approvalRows = state.approvals
    .map((row) => {
      const action =
        row.status === "pending"
          ? `<button onclick="act('approve','${escapeHtml(row.id)}')">Approve</button> <button onclick="act('reject','${escapeHtml(row.id)}')">Reject</button>`
          : escapeHtml(row.status);
      return `<tr><td>${escapeHtml(row.id)}</td><td>${escapeHtml(row.kind)}</td><td>${action}</td><td>${escapeHtml(row.created_at)}</td></tr>`;
    })
    .join("\n");
  const signalRows = state.recentSignals
    .map((row) => `<tr><td>${escapeHtml(row.ts)}</td><td>${escapeHtml(row.type)}</td><td>${escapeHtml(row.signature)}</td><td>${escapeHtml(row.session_id)}</td></tr>`)
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>mcness</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem;max-width:60rem}table{border-collapse:collapse;width:100%;margin-bottom:2rem}td,th{border-bottom:1px solid #ddd;padding:.35rem;text-align:left;font-size:.85rem}.bad{color:#b00}</style>
</head><body>
<h1>mcness engine</h1>
<p>daemon: <strong>${state.daemon.running ? "running" : "stopped"}</strong> pid=${escapeHtml(state.daemon.pid ?? "-")} heartbeat=${escapeHtml(state.daemon.heartbeat ?? "-")} ticks=${state.daemon.ticks}</p>
<p>signals=${state.counts.signals} pending=${state.counts.pending} decided=${state.counts.decided}</p>
<h2>Approvals</h2>
<table><tr><th>id</th><th>kind</th><th>status</th><th>created</th></tr>${approvalRows}</table>
<h2>Recent signals</h2>
<table><tr><th>ts</th><th>type</th><th>signature</th><th>session</th></tr>${signalRows}</table>
<script>
async function act(action, approvalId){
  await fetch('/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,approvalId})});
  location.reload();
}
setTimeout(()=>location.reload(), 5000);
</script>
</body></html>`;
}

const ACTIONS: readonly SpoolAction[] = ["approve", "reject"];

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface DashboardServerOptions {
  paths?: EnginePaths;
  root?: string;
  port?: number;
  host?: string;
}

export interface DashboardServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startEngineDashboard(options: DashboardServerOptions = {}): Promise<DashboardServer> {
  const root = options.root ?? process.cwd();
  const paths = options.paths ?? enginePaths(root);
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new Error(`dashboard must bind loopback, got ${host}`);
  }
  const port = options.port ?? 3110;

  const server = createServer((req, res) => {
    handle(req, res, paths).catch((error: unknown) => {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function handle(req: IncomingMessage, res: ServerResponse, paths: EnginePaths): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/") {
    const state = await collectState(paths);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(renderStateHtml(state));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/state") {
    sendJson(res, 200, await collectState(paths));
    return;
  }
  if (req.method === "POST" && url.pathname === "/action") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch {
      sendJson(res, 400, { error: "invalid json body" });
      return;
    }
    const record = (parsed ?? {}) as Record<string, unknown>;
    const action = record.action;
    const approvalId = record.approvalId;
    if (typeof action !== "string" || !ACTIONS.includes(action as SpoolAction)) {
      sendJson(res, 400, { error: "action must be approve or reject" });
      return;
    }
    if (typeof approvalId !== "string" || approvalId.length === 0) {
      sendJson(res, 400, { error: "approvalId is required" });
      return;
    }
    const decision = typeof record.decision === "string" ? record.decision : undefined;
    const request = writeSpoolRequest(paths.controlDir, action as SpoolAction, { approvalId, decision });
    sendJson(res, 202, { queued: request.id });
    return;
  }
  sendJson(res, 404, { error: "not found" });
}
