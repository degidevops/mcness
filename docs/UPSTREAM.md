# Upstream Pins

mcness ports selected behavior from two external projects. These are **pinned ports**, not live dependencies. Upstream changes require an intentional port plus conformance tests.

| Upstream | Source | Pinned commit | Ported into |
| --- | --- | --- | --- |
| mcrouter | local `~/.pi/agent/extensions/mcrouter` (no remote configured) | `68d858ed761fd821b4551a3241f3cff4f333e774` | `evolution/core/model/` |
| pi-swarm-suite | `https://github.com/degidevops/pi-swarm-suite` | `6985c54faf0c98701e79ae354c8ba5f6d427c146` | `evolution/core/swarm/` |

## Rules

1. `evolution/core/` must not import upstream packages, Pi extensions, or Pi harness code.
2. Upstream sync is manual: extract with `scripts/sync-upstream.sh`, inspect the diff, port only the relevant behavior, and add a conformance test.
3. Never copy an upstream file wholesale over `evolution/core/`; upstream code carries Pi-specific hooks, UI, and state that the core must not own.
4. Update the table above in the same commit that changes a pin.

## Check for drift

```bash
bash scripts/sync-upstream.sh --check
bash scripts/sync-upstream.sh mcrouter
bash scripts/sync-upstream.sh swarm
```

`--check` compares upstream `HEAD` with the pins above. Extraction writes to a temporary directory and never modifies the repository.
