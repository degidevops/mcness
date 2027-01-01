import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertFilesInScope,
  createGraph,
  createWorktree,
  discoverRoles,
  finishTask,
  listChangedFiles,
  matchesScope,
  parseReviewVerdict,
  parseRoleMarkdown,
  readyTasks,
  removeWorktree,
  retryTask,
  runReviewGate,
  serializeRoleMarkdown,
  startTask,
} from "../swarm/index.ts";

test("role markdown round-trips frontmatter and discovery prefers project roles", () => {
  const role = {
    name: "researcher",
    description: "Find facts",
    tools: ["read", "grep"],
    model: "vsllm/x",
    tier: "cheap" as const,
    systemPrompt: "Read only. Cite file:line.",
  };
  const text = serializeRoleMarkdown(role);
  const parsed = parseRoleMarkdown(text);
  assert.deepEqual(parsed, role);
  assert.equal(parseRoleMarkdown("---\nname: x\n---\nbody"), undefined);

  const base = mkdtempSync(join(tmpdir(), "mcness-roles-"));
  const userDir = join(base, "user");
  const projectDir = join(base, "project");
  mkdirSync(userDir);
  mkdirSync(projectDir);
  writeFileSync(join(userDir, "researcher.md"), serializeRoleMarkdown(role));
  writeFileSync(
    join(projectDir, "researcher.md"),
    serializeRoleMarkdown({ ...role, description: "Project override" }),
  );
  const roles = discoverRoles({ userDir, projectDir });
  assert.equal(roles.length, 1);
  assert.equal(roles[0].description, "Project override");
  assert.equal(roles[0].source, "project");
});

test("task graph computes ready tasks, blocks on failure, and supports retry", () => {
  const graph = createGraph([
    { id: "1", subject: "research", description: "d", deps: [], files: ["docs/**"] },
    { id: "2", subject: "plan", description: "d", deps: ["1"], files: ["docs/**"] },
    { id: "3", subject: "review", description: "d", deps: ["2"], files: [] },
  ]);
  assert.deepEqual(readyTasks(graph).map((task) => task.id), ["1"]);
  const running = startTask(graph, "1");
  const done = finishTask(running, "1", { status: "completed" });
  assert.deepEqual(readyTasks(done).map((task) => task.id), ["2"]);
  const failed = finishTask(startTask(done, "2"), "2", { status: "failed", error: "boom" });
  assert.equal(failed.states["2"].error, "boom");
  assert.equal(failed.states["3"].status, "blocked");
  const retried = retryTask(failed, "2");
  assert.equal(retried.states["2"].status, "ready");
  assert.throws(
    () => createGraph([{ id: "a", subject: "a", description: "", deps: ["b"], files: [] }, { id: "b", subject: "b", description: "", deps: ["a"], files: [] }]),
    /cycle/,
  );
});

test("scope matching rejects files outside declared globs", () => {
  assert.equal(matchesScope("src/a.ts", ["src/**"]), true);
  assert.equal(matchesScope("docs/a.md", ["src/**"]), false);
  assert.equal(matchesScope("README.md", ["*.md"]), true);
  assert.throws(() => assertFilesInScope(["src/a.ts", "docs/a.md"], ["src/**"]), /outside task scope/);
});

test("worktree isolates edits and reports changed files", () => {
  const repo = mkdtempSync(join(tmpdir(), "mcness-git-"));
  execFileSync("git", ["init"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  writeFileSync(join(repo, "a.txt"), "base\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
  const handle = createWorktree({ repoDir: repo });
  try {
    writeFileSync(join(handle.dir, "a.txt"), "changed\n");
    writeFileSync(join(handle.dir, "b.txt"), "new\n");
    assert.deepEqual(listChangedFiles(handle.dir), ["a.txt", "b.txt"]);
  } finally {
    removeWorktree(handle);
  }
  assert.deepEqual(listChangedFiles(repo), []);
});

test("review gate enforces scope and reviewer verdict", async () => {
  const task = { id: "1", subject: "s", description: "d", deps: [], files: ["src/**"] };
  const verdict = parseReviewVerdict("VERDICT: FAIL\nbad");
  assert.equal(verdict.ok, false);
  assert.equal(parseReviewVerdict("VERDICT: PASS").ok, true);
  const scoped = await runReviewGate({
    task,
    changedFiles: ["docs/a.md"],
    summary: "x",
    reviewer: () => ({ ok: true, reasons: [] }),
  });
  assert.equal(scoped.passed, false);
  assert.equal(scoped.scopeViolations[0], "docs/a.md");
  const strict = await runReviewGate({ task, changedFiles: ["src/a.ts"], summary: "x" });
  assert.equal(strict.passed, false);
  const passed = await runReviewGate({
    task,
    changedFiles: ["src/a.ts"],
    summary: "x",
    reviewer: ({ changedFiles }) => ({ ok: changedFiles.length === 1, reasons: [] }),
  });
  assert.equal(passed.passed, true);
});
