---
name: capture-sdk
description: Capture, mask and replay real Pi/Codex streams before mapping or .snap.md edits or when frames are unclear.
---

# Snap fixtures: record real backend streams

Frame shapes and ordering from `codex app-server` and `pi --mode rpc` (including third-party providers like Antigravity ACP) shift across releases; past bugs came from guessing. **If a fix depends on what a stream emits, record or extract it first — never fabricate frames.**

## Quota and rate limits — read first

Live recordings run real sessions on the user's account; bursts risk rate limits or account bans. Reuse an existing fixture whenever one already shows the frames (`ls service/tests/snap/{codex,pi}`), and prefer offline Pi captures over live turns.

- **Recorder guards:** Codex caps runs at `MAX_PER_RUN = 4` with a 30 s pause (`scripts/dev/capture-sdk.ts`). Live Pi allows **1 fixture per run**, uses an atomic per-user lock (`${tmpdir}/pi-capture-<uid>.lock`) with a 30 s post-run cooldown (`scripts/dev/capture-pi.ts`), and accepts only reviewed prompts allowlisted in `service/tests/snap/pi-captures.ts`. Never shorten cooldowns or loop retries.
- **Antigravity ACP concurrency:** Before capturing an ACP turn, check for competing runs with `pgrep -lf agy` on macOS (BSD `-a` omits command lines and includes ancestors) or `pgrep -af agy` on Linux. Keep prompts short and original so the model does not trip recitation retries.

## Anatomy and test tiers

Each fixture has three files under `service/tests/snap/<backend>/`: `<name>.ts` (`description`, `steps`, `verify()`), `<name>.jsonl` (header with truthful `source` for Pi + `{t, step|frame|sent|close|error|panel|control}` entries), and `<name>.snap.md` (Vitest `toMatchFileSnapshot` under `TZ=UTC`).

- **Fast tier** (run after projection or fixture edits):
  ```bash
  npm run test:fast -w service -- tests/snap/snap.test.ts tests/snap/broadcast.test.ts tests/snap/lifecycle.test.ts
  npm run test:fast -w service -- tests/snap/snap.test.ts -u   # update snapshots after explaining diff
  ```
  `snap.test.ts` checks `replay()`, `verify()`, and `.snap.md`; `broadcast.test.ts` checks live WS vs. `ClientStore` convergence; `lifecycle.test.ts` checks lifecycle/usage markers.
- **Unit/Slow tier** (not in `test:fast` — run whenever recordings or usage change):
  ```bash
  npm test -w service -- tests/snap/sentinel.test.ts tests/snap/usage-observation.test.ts
  ```
  `sentinel.test.ts` enforces privacy/anonymization and provenance (and pins the exact Pi `.snap.md` count — update it when adding a new Pi fixture); `usage-observation.test.ts` verifies terminal usage ownership.

## Record: Codex

```bash
npm run capture -- codex session-lifecycle                     # writes service/tests/snap/codex/session-lifecycle.jsonl (+ .rollout.jsonl for paired fixtures)
npm run summarize -- service/tests/snap/codex/session-lifecycle.jsonl   # folds consecutive Codex deltas
```

- **Steps & options:** `send`, `wait`, `end`, `abort`, `interrupt`, `compact`, `requeued`, plus `tools` (`dynamicTools`), `instructions`, `options`, and `files`. A `send` mid-turn is `turn/steer`; `end` restarts the app-server and resumes the thread.
- **Quota-free usage limit:** `api: "usage-limit"` routes Codex through a local HTTP stand-in returning HTTP 429 (`usage_limit_reached` + `x-codex-*` headers).
- **Defaults & redaction:** `gpt-6-luna` at low effort (`model:` overrides), cwd `/tmp/sdk-capture`, strings > 400 chars trimmed, `"data"` > 100 chars replaced with `<base64 N>`, sensitive keys redacted; failed runs write `<name>.failed.jsonl`.

## Record and extract: Pi

See [Pi recordings](../../../service/tests/snap/PI-CAPTURE.md) for provenance and anonymization details.

```bash
# Offline Pi CLI recordings with controlled local providers (zero quota)
npm run capture -- pi retry-failed
npm run capture -- pi pi-journey-collaboration
npm run capture -- pi pi-journey-abort-and-failures

# Passive anonymized get_messages excerpt from an existing Pi v3 transcript:
npm run --silent capture -- pi extract <SESSION.jsonl> <1-based-line>

# Live Pi RPC capture (1 per run; allowlisted in service/tests/snap/pi-captures.ts):
npm run capture -- pi tools-bash-edit   # or single-queue-order, image-prompt, extension-ui-dialog
# Build dist/pi-extension.mjs first. This spends one live prompt plus the model continuation.
npm run capture -- pi panel-question-roundtrip
PI_ACP_EXTENSION=/path/to/provider npm run capture -- pi antigravity-acp-turn
npm run summarize -- service/tests/snap/pi/pi-journey-collaboration.jsonl
```

- Live Pi capture runs in a disposable temp dir with `--thinking high` (`openai-codex/gpt-6.2-astra` or `antigravity-acp/gemini-4-neon`). Pi replay supports Pi-specific ops (`image`, `uiDialogResponse`, `panelCall`, `check`) and `piProject` (`service/tests/snap/fixture.ts`).
- For `panel-question-roundtrip`, build the service first with `npm run build -w service`. Pi 1.11.0 filters extension tools under `--no-tools`, so the recorder also passes `--tools ask_questions`. It waits for real Panel readiness and answers only the fixed A/B question. Keep the recorded tool result and final reply intact. The running-login contract in `pi-extension-contract.test.ts` uses a local Pi registry and requires no live recording.
- Never reconstruct RPC deltas from Pi v3 transcripts (final messages only).
- **Sanitizer allowlist:** `scripts/dev/capture-pi.ts`'s `sanitizer()` renames unknown keys to `fieldN` and scrubs unknown previews to `"sample"`. Review new fields and tool previews in the recorder allowlist before capture. Never patch recorded JSONL by hand. Inspect every changed `.jsonl` (including object keys) before committing.

## Workflow and re-record triggers

1. Find or add the fixture (`verify()` states the expected outcome) and run the Fast snap suite.
2. Record or extract missing frames, read `npm run summarize` end to end, and document newly learned frame contracts in the stream-debug skill.
3. Fix server projection first, then align client aggregation if `broadcast.test.ts` fails — never fork the logic.
4. Explain every `.snap.md` diff before accepting with `-u`, and run `sentinel.test.ts`. The checked-in tape — not the live model — is the reproducible input.

For fixtures with an active recorder, re-record when `@openai/codex`, `pi`, `pi-subagents`, panel tool schemas, or a Pi provider package changes, or when a live bug exposes uncovered frames.
