# Proposal Quality Gate

`evolution/builder/strategy/quality.ts` deterministically blocks low-value or fabricated evolution proposals before admission and deployment.

## Behavior

- Rejects generic boilerplate phrases (for example auto-generated mitigation templates and reproduce-and-verify advice).
- Requires skill bodies to be at least 160 characters and 25 words with concrete operational detail (backticked commands/paths, error tokens, or flags).
- Extracts concrete evidence tokens from `SignalCluster.sample_details`/`swarm_contexts`; rejects proposals with no grounded evidence reference.
- Refuses to fabricate a heuristic proposal when a cluster has no concrete actionable evidence.
- Runs in durable propose (`evolution/engine/tasks/propose.ts`), heuristic/LLM/swarm builder synthesizers, and enforce artifact validation (`validateSkillContent` / `validateProposalArtifacts`).
- Durable propose pre-filters zero-evidence clusters before synthesis; attempts/backoff and evidence hashes live in SQLite (`evolution/engine/attempts.ts`), and retry happens only when the evidence hash changes.

## Verify

```bash
node --test evolution/builder/test/quality.test.ts evolution/builder/test/validator.test.ts evolution/builder/test/propose-swarm.test.ts evolution/engine/test/v35-tasks.test.ts evolution/engine/test/cycle.test.ts
```

Expected: all tests pass, including rejection of generic boilerplate and acceptance of a grounded skill with concrete evidence and verification steps.
