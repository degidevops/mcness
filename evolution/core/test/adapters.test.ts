import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiAdapter, createPiArtifactAdapter, createPiSessionAdapter, buildPiInvokeArgs } from "../../adapters/pi/index.ts";
import { serializeRoleMarkdown } from "../swarm/roles.ts";

test("pi session adapter discovers agent and swarm team sessions", () => {
  const base = mkdtempSync(join(tmpdir(), "mcness-pi-adapter-"));
  const sessions = join(base, "sessions");
  const project = join(base, "project");
  mkdirSync(join(sessions, "a"), { recursive: true });
  mkdirSync(join(project, ".pi", "swarm", "teams", "t1"), { recursive: true });
  writeFileSync(join(sessions, "a", "s1.jsonl"), "{}\n");
  writeFileSync(join(project, ".pi", "swarm", "teams", "t1", "w1.jsonl"), "{}\n");
  const adapter = createPiSessionAdapter({ sessionsRoot: sessions, projectRoot: project });
  assert.equal(adapter.name, "pi-sessions");
  assert.deepEqual(
    adapter.listSessionFiles().map((file) => file.slice(base.length + 1)),
    ["project/.pi/swarm/teams/t1/w1.jsonl", "sessions/a/s1.jsonl"].sort((a, b) => a.localeCompare(b))
  );
});

test("pi artifact adapter lists artifacts and parses role files", () => {
  const base = mkdtempSync(join(tmpdir(), "mcness-pi-artifacts-"));
  const home = join(base, "agent");
  mkdirSync(join(home, "skills", "s1"), { recursive: true });
  mkdirSync(join(home, "agents"), { recursive: true });
  mkdirSync(join(home, "extensions", "e1"), { recursive: true });
  writeFileSync(join(home, "skills", "s1", "SKILL.md"), "---\nname: s1\ndescription: x\n---\nbody\n");
  writeFileSync(
    join(home, "agents", "researcher.md"),
    serializeRoleMarkdown({
      name: "researcher",
      description: "Find facts",
      tools: ["read"],
      systemPrompt: "Read only.",
    }),
  );
  const adapter = createPiArtifactAdapter({ agentHome: home });
  const kinds = adapter.listArtifacts().map((artifact) => `${artifact.kind}:${artifact.name}`).sort();
  assert.deepEqual(kinds, ["agent:researcher", "extension:e1", "skill:s1"]);
  assert.equal(adapter.listRoles()[0].systemPrompt, "Read only.");
  const full = createPiAdapter({ sessionsRoot: join(base, "sessions"), agentHome: home });
  assert.equal(full.name, "pi");
});

test("pi invoker builds headless args with system prompt and model", () => {
  const args = buildPiInvokeArgs(
    { systemPrompt: "Sys", prompt: "Hello", model: "vsllm/m1" },
    ["/tmp/ext"],
  );
  assert.deepEqual(args, ["-p", "--no-extensions", "--no-session", "--model", "vsllm/m1", "--extension", "/tmp/ext", "Sys\n\nHello"]);
});

test("core has no direct harness or engine imports", () => {
  const coreDir = join(process.cwd(), "evolution", "core");
  const violations: string[] = [];
  const walk = (dir: string): void => {
    if (dir.endsWith("/test")) return;
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!full.endsWith(".ts")) continue;
      const text = readFileSync(full, "utf8");
      if (/from\s+["'][^"']*(pi-durable|pi-coding-agent|chord|evolution\/(engine|builder)|\.\.\/(engine|builder)|\.\.\/adapters)/.test(text)) {
        violations.push(full);
      }
    }
  };
  walk(coreDir);
  assert.deepEqual(violations, []);
});
