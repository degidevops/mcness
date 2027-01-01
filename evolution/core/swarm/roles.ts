import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SwarmTier = "lead" | "worker" | "cheap";

export interface SwarmRoleSpec {
  name: string;
  description: string;
  tools: string[];
  model?: string;
  tier?: SwarmTier;
  systemPrompt: string;
  source?: "project" | "user" | "inline";
  filePath?: string;
}

const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseTools(value: string): string[] | undefined {
  const trimmed = value.trim();
  const raw = trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1).split(",")
    : trimmed.split(",");
  const tools = raw.map((item) => unquote(item)).filter((item) => item.length > 0);
  return tools.length > 0 ? tools : undefined;
}

function parseFrontmatter(content: string): { fields: Record<string, string>; body: string } | undefined {
  const normalized = content.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---\n")) return undefined;
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return undefined;
  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 4).replace(/^\n+/, "").trim();
  const fields: Record<string, string> = {};
  let currentListKey: string | undefined;
  for (const line of header.split("\n")) {
    if (/^\s+-\s+/.test(line) && currentListKey) {
      const item = unquote(line.replace(/^\s+-\s+/, ""));
      fields[currentListKey] = fields[currentListKey] ? `${fields[currentListKey]},${item}` : item;
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    currentListKey = value.trim() === "" ? key : undefined;
    fields[key] = value.trim();
  }
  return { fields, body };
}

export function parseRoleMarkdown(content: string): SwarmRoleSpec | undefined {
  const parsed = parseFrontmatter(content);
  if (!parsed) return undefined;
  const { fields, body } = parsed;
  const name = fields.name ? unquote(fields.name) : "";
  const description = fields.description ? unquote(fields.description) : "";
  if (!name || !description) return undefined;
  const tools = fields.tools ? parseTools(fields.tools) ?? [] : [];
  if (!tools.every((tool) => TOOL_NAME_RE.test(tool))) return undefined;
  const tier =
    fields.tier === "lead" || fields.tier === "worker" || fields.tier === "cheap" ? fields.tier : undefined;
  const model = fields.model ? unquote(fields.model) : undefined;
  return {
    name,
    description: description.replace(/\s+/g, " "),
    tools,
    ...(model ? { model } : {}),
    ...(tier ? { tier } : {}),
    systemPrompt: body,
  };
}

export function serializeRoleMarkdown(role: SwarmRoleSpec): string {
  const lines = [
    "---",
    `name: ${role.name}`,
    `description: ${JSON.stringify(role.description.replace(/\s+/g, " "))}`,
    `tools: ${JSON.stringify(role.tools)}`,
  ];
  if (role.model) lines.push(`model: ${JSON.stringify(role.model)}`);
  if (role.tier) lines.push(`tier: ${role.tier}`);
  lines.push("---", "", role.systemPrompt.trim(), "");
  return lines.join("\n");
}

export function loadRoleDir(dir: string, source: "project" | "user"): SwarmRoleSpec[] {
  if (!existsSync(dir)) return [];
  const roles: SwarmRoleSpec[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!entry.name.endsWith(".md")) continue;
    const filePath = join(dir, entry.name);
    const role = parseRoleMarkdown(readFileSync(filePath, "utf8"));
    if (!role) continue;
    roles.push({ ...role, source, filePath });
  }
  return roles.sort((a, b) => a.name.localeCompare(b.name));
}

export function discoverRoles(options: { userDir?: string; projectDir?: string }): SwarmRoleSpec[] {
  const map = new Map<string, SwarmRoleSpec>();
  for (const role of loadRoleDir(options.userDir ?? "", "user")) map.set(role.name, role);
  for (const role of loadRoleDir(options.projectDir ?? "", "project")) map.set(role.name, role);
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}
