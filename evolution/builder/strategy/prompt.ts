import type { SignalCluster } from "../cluster.ts";

export function buildSynthesisPrompt(cluster: SignalCluster, context?: Record<string, unknown>): string {
  return `You are the autonomous strategy component (L3) of mcness, an evolution harness for coding agents.
Your task is to analyze a repeated failure signature recorded in the system ledger and propose a precise, minimal L3 mitigation.

### Failure Cluster Details:
- Signature: ${cluster.signature}
- Type: ${cluster.type}
- Count: ${cluster.count}
- First Seen: ${cluster.first_seen}
- Last Seen: ${cluster.last_seen}
- Samples / Detail:
${JSON.stringify(cluster.sample_details.slice(0, 3), null, 2)}

${context ? `### Additional Context:\n${JSON.stringify(context, null, 2)}\n` : ""}

### Rules & Constraints:
1. Target layer MUST be "L3". You are strictly FORBIDDEN from modifying L1 (constitution, enforce) or L2 (bench anchors).
2. The proposal can target:
   - Rule updates (AGENTS.md, keeping it under 60 lines with Reason traces).
   - A skill file (e.g. evolution/artifacts/skills/<name>/SKILL.md).
   - An extension file (e.g. evolution/artifacts/extensions/<name>/index.ts or evolution/ledger/core.ts).
3. Every "create" or "modify" change MUST include the COMPLETE replacement file content in the content field (never send a diff-only modify; diff is informational only and is ignored). "delete" must omit content. Paths must be repo-relative and must not contain '..' or absolute paths.
4. Ground the proposal in at least one concrete evidence item from Samples above (file path, command, module name, error code, or output fragment). Generic advice that could apply to any failure will be rejected.
5. Do NOT use generic boilerplate such as "investigate the exact failed operation", "reproduce it, identify the root cause", "apply the smallest Layer 3 correction", "rerun the full benchmark gate", or "mitigation guidance for repeated signals".
6. Skill bodies must be at least 160 characters and 25 words, and must include concrete operational detail (backticked command/path/error token) plus explicit verification steps.
7. Title must be at least 5 chars, description and explanation at least 15 chars each, and changes must be non-empty.
8. Never run shell commands to discover state; rely only on the cluster data above. Do not claim tests or benchmarks ran unless the gate actually runs them.
9. Output MUST be valid JSON and NOTHING ELSE (no markdown wrap, no conversational prose, no thinking outside json).

### Output Schema:
{
  "id": "cand-<signature>-<uniqueId>",
  "target_layer": "L3",
  "trigger_signature": "${cluster.signature}",
  "title": "Short title describing mitigation",
  "description": "Clear explanation of the mitigation",
  "changes": [
    {
      "path": "path/to/target/file",
      "action": "modify" | "create" | "delete",
      "content": "Complete file content (required for create/modify, omitted for delete)",
      "diff": "Optional informational notes; ignored by apply"
    }
  ],
  "explanation": "Why this change solves the failure without regressions"
}
`;
}
