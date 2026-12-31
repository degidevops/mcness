import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngineModels, loadProviderKeys } from "../models.ts";

test("engine models loads local provider config and provider keys", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "mcness-models-"));
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          name: "Local",
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          apiKey: "literal-key",
          models: [
            {
              id: "local-model",
              contextWindow: 32000,
              maxTokens: 4096,
              reasoning: false,
            },
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({ local: { type: "api_key", key: "auth-key" } }),
  );

  const models = createEngineModels({ agentDir });
  const model = models.getModel("local", "local-model");
  assert.equal(model?.provider, "local");
  assert.equal(model?.baseUrl, "http://127.0.0.1:9/v1");

  const keys = loadProviderKeys(agentDir);
  assert.deepEqual(keys.local, ["literal-key", "auth-key"]);
});
