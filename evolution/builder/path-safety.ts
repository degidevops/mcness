import { isAbsolute, normalize, relative, resolve, sep } from "node:path";

export function normalizeSafeRelativePath(input: string): string | null {
  if (typeof input !== "string" || input.length === 0) return null;
  if (input.includes("\0")) return null;
  if (input.includes("\\")) return null;
  if (isAbsolute(input) || input.startsWith("/") || /^[a-zA-Z]:/.test(input)) return null;
  const normalized = normalize(input).replaceAll("\\", "/");
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  if (normalized.split("/").some((part) => part === ".." || part === "")) return null;
  return normalized;
}

export function resolveSafePath(root: string, relPath: string): string | null {
  const safeRel = normalizeSafeRelativePath(relPath);
  if (!safeRel) return null;
  const rootAbs = resolve(root);
  const target = resolve(rootAbs, safeRel);
  const rel = relative(rootAbs, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) return null;
  return target;
}
