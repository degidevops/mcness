# PR Publish Automation & Rebase-Safe Rollback

`evolution/builder/enforce/publish.ts` publishes every candidate that passes the L1 gate as one pull request per repository, merges it, then deploys to the runtime only after both merges succeed.

## Flow

1. Preflight: both `mcness` and `dstack` checkouts must be on the base branch and synced with `origin` (`mcness` tolerates only report artifacts `evolution/reports/audit.jsonl` and `last-known-good.json` dirty).
2. `mcness`: branch `evolve/<patch-id>` → `applyPatchCommit` (structured metadata commit) → `chore(evolution): record applied patch <patch-id>` commit → push → `gh pr create` → `gh pr merge --rebase --delete-branch` → poll until `MERGED` → sync local `main`.
3. `dstack`: branch `evolve/<patch-id>` → `mirrorCandidateToDstack` (artifacts under `skills/`, `harnesses/pi/extensions/`, `agents/`) → stage `apps/mcness` gitlink → verify `160000 <merged mcness HEAD>` → commit → push → PR → rebase merge → poll → sync local `main`.
4. Runtime deploy: `deployCandidate` installs artifacts into `~/.pi/agent` and mirrors/syncs dstack.

## Fail-Closed Semantics

- Network/push errors retry once; any persistent failure returns `{ success: false, fatal: true }`.
- The durable cycle publishes the mcness PR then the dstack PR, deploys only after both merge, and records `fatal` in the cycle state so the daemon stops instead of continuing.
- If the `dstack` PR fails after the `mcness` PR merged, the runtime is not deployed and the open dstack branch/PR is left for the operator.
- `executeRollback` resolves the patch commit by metadata (`apply patch <patch-id>`) when rebase-merge rewrote its SHA, so rollback still works after PR merge.

## Verification

```bash
node --test evolution/builder/test/publish.test.ts evolution/builder/test/apply.test.ts
```

`publish.test.ts` builds two real temporary git repos with bare origins and a fake `gh` runner that performs PR create/merge/view against them. It asserts retry-once push recovery, both PRs merged, dstack artifact + gitlink contents, runtime deployment, and the fail-closed dstack failure path. `apply.test.ts` asserts rollback after a commit-amend SHA rewrite.
