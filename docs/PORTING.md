# Porting Guide

`evolution/core/` is the portable, harness-agnostic core. Harness specifics live in `evolution/adapters/<harness>/`. The engine (`evolution/engine/`) wires durable tasks to core modules and adapters.

## Core layout

- `evolution/core/model/` — routing config, credentials, model catalog, fallback router, and `ModelGateway` for direct `pi-ai` calls.
- `evolution/core/swarm/` — role markdown contracts, task graph with dependencies, git worktree isolation, scope checks, and review gate.
- `evolution/core/adapters/` — contracts only (`SessionAdapter`, `AgentInvoker`, `ArtifactAdapter`, `HarnessAdapter`).

## Pi adapter

- `evolution/adapters/pi/sessions.ts` discovers `~/.pi/agent/sessions/**/*.jsonl` and project `.pi/swarm/teams/**/*.jsonl`.
- `evolution/adapters/pi/artifacts.ts` lists Pi skills, agents, and extensions; parses agent roles with the core role parser.
- `evolution/adapters/pi/invoker.ts` runs headless `pi -p --no-extensions --no-session --model ...`.
- `evolution/engine/adapters/pi-cli.ts` is a compatibility wrapper for existing engine callers.

Core tests enforce that `evolution/core/` has no imports from `pi-durable`, `pi-coding-agent`, `chord`, `evolution/engine`, `evolution/builder`, or `evolution/adapters`.

## mcrouter mapping

| Upstream behavior | Core implementation | Status |
| --- | --- | --- |
| Virtual model primary + fallbacks | `model/config.ts`, `model/router.ts` | Ported |
| Key-pool rotation on rate limits | `model/router.ts`, `model/gateway.ts` | Ported |
| Exponential cooldown with cap | `model/router.ts` | Ported |
| Per-attempt timeout with abort propagation | `model/router.ts` (`withAbortTimeout`) | Ported |
| Credentials and provider catalog | `model/catalog.ts`, `model/importer.ts` | Ported |
| Pi extension hooks and HTTP routes | — | Excluded (adapter concern) |
| mcrouter legacy config file loading | `model/importer.ts` | Import only; runtime reads `~/.mcness/*.json`; refresh with `mcness import-config` |

`routing.json` never stores API keys. Keys live in `~/.mcness/credentials.json` (mode 0600), and provider catalog definitions live in `~/.mcness/models.json`.

## pi-swarm-suite mapping

| Upstream behavior | Core implementation | Status |
| --- | --- | --- |
| Role contracts with frontmatter | `swarm/roles.ts` | Ported |
| Task graph, dependencies, retry/block | `swarm/tasks.ts` | Ported (minimal) |
| Worktree isolation and file scopes | `swarm/worktree.ts` | Ported |
| Independent review gate | `swarm/gate.ts` | Ported (minimal) |
| Team dashboard, messaging, budgets | — | Excluded |
| Plan approval workflow and UI | — | Excluded |
| Cross-process team runtime | — | Excluded (engine durable tasks own orchestration) |
| Delegate ACP parity (background runs, wait/cancel/resume, fleet, nested delegation) | — | Excluded (Pi extension concern; engine durable tasks own async lifecycle) |

## Conformance tests

- `evolution/core/test/model-config.test.ts`
- `evolution/core/test/model-gateway.test.ts`
- `evolution/core/test/swarm-core.test.ts`
- `evolution/core/test/adapters.test.ts`
- `evolution/engine/test/tasks.test.ts` (reflect task with injected fake `SessionAdapter`)
