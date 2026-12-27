# Feature: In-Band Signal Recorder & Ledger

Records user corrections, tool errors, failed checks, rework, and episode checkpoints without altering agent behavior (zero-behavior change).

## Sub-features
- **Zero-behavior guarantee**: All extension event handlers return `undefined`, acting strictly as notification observers.
- **Error classification**: Heuristically classifies output into `tool_error`, `failed_check`, or `rework`.
- **Append-only ledger**: Records immutable JSON lines into `evolution/ledger/signals.jsonl` or global path.

## How to Get to It
Active automatically whenever `pi` runs with `.pi/extensions/signal-recorder/` loaded, or driven via unit tests and test suites.

## Driving It

### Preconditions
Node.js 22+ installed.

### Verification Command
```bash
node --test .pi/extensions/signal-recorder/test/recorder.test.ts
```

### Expected Result
11 unit tests pass, confirming `validateEntry`, regex classifiers, zero-behavior return values, and debounce windowing.

## Gotchas
- Ledger file must never be edited or truncated manually; it is strictly append-only.
- In tests, ensure `MCNESS_LOCAL_LEDGER=1` or temporary directory chdir is used to prevent polluting production ledger.
