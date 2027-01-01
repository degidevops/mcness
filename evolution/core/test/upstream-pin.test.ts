import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function upstreamPins(): Map<string, string> {
  const markdown = readFileSync(resolve(repoRoot, "docs/UPSTREAM.md"), "utf8");
  const pins = new Map<string, string>();
  for (const line of markdown.split("\n")) {
    const match = /^\| (mcrouter|pi-swarm-suite) \|.*\| `([0-9a-f]{40})` \|/.exec(line);
    if (match) pins.set(match[1], match[2]);
  }
  return pins;
}

function scriptPins(): Map<string, string> {
  const script = readFileSync(resolve(repoRoot, "scripts/sync-upstream.sh"), "utf8");
  const pins = new Map<string, string>();
  const mcrouter = /^MCROUTER_PIN="([0-9a-f]{40})"$/m.exec(script);
  const swarm = /^SWARM_PIN="([0-9a-f]{40})"$/m.exec(script);
  if (mcrouter) pins.set("mcrouter", mcrouter[1]);
  if (swarm) pins.set("pi-swarm-suite", swarm[1]);
  return pins;
}

test("docs/UPSTREAM.md and scripts/sync-upstream.sh pin the same upstream commits", () => {
  const docs = upstreamPins();
  const script = scriptPins();
  assert.equal(docs.size, 2);
  assert.equal(script.size, 2);
  for (const [name, commit] of docs) {
    assert.equal(script.get(name), commit, `${name} pin mismatch`);
  }
});
