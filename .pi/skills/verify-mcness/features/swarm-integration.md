# Feature 6: Multi-Agent Swarm Integration & Worktree Isolation Gate

## What it does
Orchestrates autonomous proposal synthesis using a 3-agent pipeline (`Researcher` $\to$ `Planner` $\to$ `Reviewer`), evaluates mutation candidates in isolated git worktrees with zero workspace residue, and validates/deploys swarm agent specifications to `~/.pi/agent/agents/`.

## User & Operator POV
- When friction occurs across multiple turns, mcness synthesizes proposals through specialized swarm roles rather than a single monolithic prompt:
  1. **Researcher**: Isolates root-cause failure signatures and durable learnings from transient noise.
  2. **Planner**: Drafts precise JSON candidate modifications for Layer 3.
  3. **Reviewer**: Strictly verifies constitutional compliance (L1/L2 non-tampering and <=60 line AGENTS.md budget).
- Candidate patches are benchmarked inside an ephemeral git worktree (`mcness-wt-*`) on an isolated branch (`mcness-gate-*`). The operator's active git working directory is never tainted by failing benchmarks or half-applied patches.
- If approved, candidate agent specifications in `agents/*.md` are automatically validated and deployed to `~/.pi/agent/agents/`.

## Source Entry Points
- `evolution/builder/strategy/propose-swarm.ts:89`: `SwarmProposalSynthesizer` implementation and role prompt builders (`buildResearcherPrompt`, `buildPlannerPrompt`, `buildReviewerPrompt`).
- `evolution/builder/enforce/worktree-gate.ts:26`: `evaluateInIsolatedWorktree()` creating, benchmarking, and destroying isolated worktrees with zero residue.
- `evolution/builder/enforce/validate-artifact.ts:69`: `validateSwarmAgentContent()` validating system prompt instructions and role definitions.
- `evolution/builder/enforce/deploy.ts:104`: `deployCandidate()` swarm agent deployment block (syncing approved roles to `~/.pi/agent/agents/`).

## Live Verification Recipe
```bash
node --test evolution/builder/test/propose-swarm.test.ts evolution/builder/test/worktree-gate.test.ts evolution/builder/test/validator.test.ts
```

Expected output:
- All unit tests pass (`fail 0`).
- Swarm proposal synthesis passes 3-agent workflow and fallback paths.
- Worktree gate confirms temporary worktrees and branches are completely pruned after evaluation.
