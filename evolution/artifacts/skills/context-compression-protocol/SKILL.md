---
name: context-compression-protocol
description: "Gate every compress call on acp_status and stay inside bili-recommended spans to avoid compress.requireRecommendation REFUSED errors."
---

# Context compression protocol

Routes that enforce `compress.requireRecommendation` refuse any `compress` span that `bili` does not currently recommend: `[Compression REFUSED: out-of-bounds compression is disabled on this route ... Call acp_status for the current compressible ranges and stay within them]`.

## Procedure

1. Call `acp_status` in the same turn (or immediately before) every `compress` call, and read the current compressible ranges before choosing a span.
2. Choose a `start`-`end` span that lies entirely inside one listed range. Subdividing a listed span into smaller chunks is allowed, and re-folding an `already-compressed` block to update its summary is allowed.
3. Never infer foldability from message recency, message index, or span size — the recommendation is dynamic and driven by route policy, not by what looks large in context.
4. On `Compression REFUSED`, break the retry loop: do not retry the same span or an adjacent sibling span. Re-run `acp_status` and re-target. If no recommended range covers what you need to drop, stop calling `compress` and use subagent delegation or plain summarization instead.

## Verification

- Scripted check: mock `acp_status` returning a compressible range, then issue `compress` inside that range and assert success.
- Scripted check: feed a `REFUSED` response for an out-of-bounds span and assert the next tool call is `acp_status`, never a second blind `compress`.
- Replay a recorded `0ac1161d` session (e.g. the `m00140`-`m00143` span refusal) and confirm the retry loop does not reappear.
