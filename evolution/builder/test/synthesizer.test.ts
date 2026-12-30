import test from "node:test";
import assert from "node:assert/strict";
import type { SignalCluster } from "../cluster.ts";
import {
  extractProposalJson,
  loadModelsConfig,
  HeadlessPiSynthesizer,
  buildHeadlessPiArgs,
  type ModelsConfig,
} from "../strategy/propose-llm.ts";
import { homedir } from "node:os";
import { join } from "node:path";

const sampleCluster: SignalCluster = {
  signature: "sig-err-1234",
  type: "tool_error",
  count: 3,
  first_seen: "2026-12-25T10:00:00Z",
  last_seen: "2026-12-25T11:00:00Z",
  sample_details: [{ type: "tool_error", tool: "bash", command: "test", error: "ENOMEM" }],
  qualifies_for_patch: true,
};

test("extractProposalJson: extracts clean json correctly", () => {
  const jsonStr = JSON.stringify({
    id: "cand-sig-1",
    target_layer: "L3",
    trigger_signature: "sig-err-1234",
    title: "Fix memory error",
    description: "Add memory guard",
    changes: [{ path: "some/path.ts", action: "modify" }],
    explanation: "Fixes memory crash",
  });
  const res = extractProposalJson(jsonStr);
  assert.ok(res);
  assert.equal(res.id, "cand-sig-1");
  assert.equal(res.target_layer, "L3");
});

test("extractProposalJson: extracts json enclosed in markdown codeblock", () => {
  const raw = `Here is the proposed fix:
\`\`\`json
{
  "id": "cand-sig-markdown",
  "target_layer": "L3",
  "trigger_signature": "sig-err-1234",
  "title": "Fix inside markdown",
  "description": "Works inside codeblocks",
  "changes": [],
  "explanation": "Valid json"
}
\`\`\`
Hope this helps!`;
  const res = extractProposalJson(raw);
  assert.ok(res);
  assert.equal(res.id, "cand-sig-markdown");
  assert.equal(res.title, "Fix inside markdown");
});

test("extractProposalJson: rejects non-L3 or malformed proposals", () => {
  const l1Proposal = JSON.stringify({
    id: "cand-l1",
    target_layer: "L1",
    trigger_signature: "sig",
    title: "Tamper L1",
    changes: [],
  });
  assert.equal(extractProposalJson(l1Proposal), null);

  const invalidJson = "{ not json }";
  assert.equal(extractProposalJson(invalidJson), null);
});

test("loadModelsConfig: loads valid primary and fallback models from constitution", () => {
  const cfg = loadModelsConfig();
  assert.ok(cfg.primary);
  assert.ok(Array.isArray(cfg.fallbacks));
  assert.ok(cfg.timeout_seconds);
});

test("buildHeadlessPiArgs: loads configured extensions explicitly while disabling discovery", () => {
  const args = buildHeadlessPiArgs("mcrouter/auto", "prompt-body", [
    "~/.pi/agent/extensions/mcrouter/index.ts",
  ]);
  assert.equal(args[args.length - 1], "prompt-body");
  assert.ok(args.includes("--no-extensions"));
  assert.ok(args.includes("--no-session"));
  const extensionIndex = args.indexOf("--extension");
  assert.ok(extensionIndex >= 0);
  assert.equal(
    args[extensionIndex + 1],
    join(homedir(), ".pi/agent/extensions/mcrouter/index.ts"),
  );
});

test("HeadlessPiSynthesizer: Gate G2 simulation — automatically routes to fallback when primary model fails", async () => {
  const modelsConfig: ModelsConfig = {
    primary: "model-primary-failing",
    fallbacks: ["model-fallback-working"],
    timeout_seconds: 5,
    extensions: ["~/.pi/agent/extensions/mcrouter/index.ts"],
  };

  const executedModels: string[] = [];
  const seenExtensions: (string[] | undefined)[] = [];

  const mockRunner = (
    model: string,
    prompt: string,
    timeoutMs: number,
    extensions?: string[],
  ): string => {
    executedModels.push(model);
    seenExtensions.push(extensions);
    if (model === "model-primary-failing") {
      throw new Error("Simulated 429 RateLimit or Timeout on primary model");
    }
    if (model === "model-fallback-working") {
      return JSON.stringify({
        id: "cand-fallback-ok",
        target_layer: "L3",
        trigger_signature: "sig-err-1234",
        title: "Fallback generated fix",
        description: "Adds a guard for ENOMEM failures during bash commands",
        changes: [
          {
            path: "evolution/artifacts/skills/enomem-guard/SKILL.md",
            action: "create",
            content:
              "---\nname: enomem-guard\ndescription: Handles ENOMEM failures in bash commands\n---\n# ENOMEM guard\n\nWhen the `bash` tool exits with ENOMEM, inspect the failing command and reduce batch parallelism before retrying. Reproduce the failure with a small input in `/tmp/enomem-check`, capture the exit code, and apply the minimal Layer 3 artifact change that avoids the memory spike.\n",
          },
        ],
        explanation: "Grounded in the recurring ENOMEM error from the bash tool",
      });
    }
    throw new Error(`Unexpected model: ${model}`);
  };

  const synthesizer = new HeadlessPiSynthesizer(modelsConfig, mockRunner);
  const proposal = await synthesizer.synthesize(sampleCluster);

  assert.ok(proposal);
  assert.equal(proposal.id, "cand-fallback-ok");
  assert.equal(proposal.title, "Fallback generated fix");
  // Proves primary was tried first, failed, and fallback was called
  assert.deepEqual(executedModels, ["model-primary-failing", "model-fallback-working"]);
  assert.deepEqual(seenExtensions, [
    ["~/.pi/agent/extensions/mcrouter/index.ts"],
    ["~/.pi/agent/extensions/mcrouter/index.ts"],
  ]);
});

test("HeadlessPiSynthesizer: returns null if cluster does not qualify for patch", async () => {
  const unqualCluster: SignalCluster = { ...sampleCluster, qualifies_for_patch: false };
  const synthesizer = new HeadlessPiSynthesizer();
  const proposal = await synthesizer.synthesize(unqualCluster);
  assert.equal(proposal, null);
});
