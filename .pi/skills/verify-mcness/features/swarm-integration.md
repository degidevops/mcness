# Feature 6: Multi-Agent Swarm Integration & Worktree Isolation Gate

## What it does
Connects mcness end-to-end to `pi-swarm-suite` and `dstack`:
- **Swarm-aware signal ingestion**: reads real pi-swarm-suite worker env (`PI_SWARM_MATE`, `PI_SWARM_TEAM_DIR`, `PI_SWARM_TASK_ID`) and infers `{agent, team, taskId, worktree}` from worker session layout `.pi/swarm/teams/<team>/sessions/<taskId>` plus session-header `cwd` (`.pi/swarm/worktrees/<mate>`). The reflector scans both global sessions and project swarm team sessions, writing `swarm` metadata onto ledger entries.
- **3-agent proposal synthesis**: `run-cycle.ts` defaults to `SwarmProposalSynthesizer` (`Researcher` → `Planner` → `Reviewer`) wired to a production `pi -p --model ... --no-extensions --no-session` runner (`MCNESS_PI_BIN` / `PI_SWARM_PI_BIN` override) that explicitly loads provider extensions configured in `evolution/constitution/models.json` (`extensions`, e.g. `~/.pi/agent/extensions/mcrouter/index.ts`), with automatic fallback to `HeadlessPiSynthesizer`.
- **Worktree-isolated gate**: candidate patches are always benchmarked inside an ephemeral git worktree (`mcness-wt-*`) on branch `mcness-gate-*`, then removed; zero workspace residue.
- **Strict swarm agent validation & deployment**: agent proposals must be `.md` with YAML frontmatter (`name`, `description`, optional `tier: lead|worker|cheap`) and a non-empty prompt body, matching pi-swarm-suite's `.pi/agents` format. Approved agents deploy to `~/.pi/agent/agents/`.
- **dstack mirror + sync**: deployed skills/extensions/agents are mirrored into the dstack repo (including deletions) and `scripts/sync.sh --harness pi` runs with `PI_AGENT_DIR=<piAgentRoot>`.

## User & Operator POV
- Worker sessions created by pi-swarm-suite are reflected automatically without an in-session extension; their ledger signals carry `swarm` metadata for per-agent/team clustering.
- Evolution cycles synthesize proposals via the 3-role swarm pipeline; if any role fails or rejects, the cycle falls back to the single-model headless synthesizer instead of failing.
- Failing candidates never touch the operator's working tree or branches.
- Deployed artifacts stay consistent between `~/.pi/agent/`, the dstack repo mirror, and dstack's sync output.

## Source Entry Points
- `evolution/ledger/core.ts:56`: `readSwarmContext()`; `:75`: `inferSwarmContextFromSession()`.
- `evolution/builder/reflect.ts:140`: swarm context inference/propagation; `:199`: swarm team sessions root scan.
- `evolution/builder/watch.ts`: fs-watch on global sessions and `<root>/.pi/swarm/teams`.
- `evolution/builder/strategy/propose-swarm.ts`: `createDefaultSwarmAgentRunner()`; `createDefaultSwarmSynthesizer()`; `SwarmProposalSynthesizer` (async runner with abort signal propagation).
- `evolution/builder/run-cycle.ts`: production swarm synthesizer default; async `synthesize(cluster, { root, signal })` with timeout/abort, heartbeat, evidence prefilter, retry backoff, and `skipped_count`.
- `evolution/builder/enforce/worktree-gate.ts:25`: `evaluateInIsolatedWorktree()`.
- `evolution/builder/enforce/validate-artifact.ts:89`: `validateSwarmAgentContent()`; `:127`: `validateProposalArtifacts()`.
- `evolution/builder/enforce/deploy.ts:106`: `deployCandidate()`; agent deployment `:216-223`; dstack mirror/sync `:252-291`.

## Live Verification Recipe
```bash
set -e
TMP_HOME="$(mktemp -d)"
TMP_PI="$(mktemp -d)"
trap 'rm -rf "$TMP_HOME" "$TMP_PI"' EXIT
BEFORE_WT=$(git worktree list | wc -l)
BEFORE_BR=$(git branch | wc -l)
MCNESS_HOME="$TMP_HOME" MCNESS_PI_AGENT_ROOT="$TMP_PI" node --test \
  evolution/ledger/test/core.test.ts \
  evolution/builder/test/reflect.test.ts \
  evolution/builder/test/propose-swarm.test.ts \
  evolution/builder/test/worktree-gate.test.ts \
  evolution/builder/test/validator.test.ts \
  evolution/builder/test/deploy.test.ts
AFTER_WT=$(git worktree list | wc -l)
AFTER_BR=$(git branch | wc -l)
test "$AFTER_WT" -eq "$BEFORE_WT"
test "$AFTER_BR" -eq "$BEFORE_BR"
```

Expected output:
- All tests pass (`fail 0`): swarm env/session ingestion, 3-agent pipeline + fallback, production runner role order, strict agent spec validation, dstack create/mirror/delete + `PI_AGENT_DIR` sync env, zero worktree/branch residue.
- `run-cycle.ts` uses `createDefaultSwarmSynthesizer()` in production (non-dry-run), passes an abort signal per cluster, and demonstrates `HeadlessPiSynthesizer` fallback on swarm failure.
