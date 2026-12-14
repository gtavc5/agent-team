---
name: add-model
description: Add, rename, or retire a native Codex model in service/src/config/presets.ts, or diagnose why a Pi or Antigravity ACP model is missing or rejected at runtime. Read before editing presets.ts, changing enabledModels, or bumping @openai/codex.
---

# Add or diagnose a model

`MODEL_OPTIONS` in `service/src/config/presets.ts` controls only the **native Codex** picker; Pi models come dynamically from Pi's catalog and are never hardcoded in `presets.ts`. Listing a Codex slug does not prove the pinned binary or account can run it, and a missing Pi model almost never needs a YAAT code change.

## Pi RPC and Antigravity ACP

Use full `provider/model` IDs in `[projects].model` or `[[agent_presets]]` `model` (`[pi].default_model` is retired and ignored).

1. **Check `enabledModels` first (most common cause):** Models already built into Pi are hidden from the picker and rejected by `PiCatalog` when host `~/.pi/agent/settings.json` filters them out via `enabledModels` (synced into `<instance>/state/pi-home/settings.json` by `prepareControlledPiAgentHome()`). Note that `enabledModels` filters YAAT's picker and `PiCatalog`, whereas `pi-subagents` resolves explicit catalog models independently.
2. **Live reload vs. restart:** `watchConfig()` polls `<instance>/config.toml`, not `~/.pi/agent/settings.json`.
   - After editing `enabledModels`, `touch` your instance `config.toml` (e.g. `~/.yaat/config.toml`) to trigger `refreshPiCatalog()` and `PiCatalog.invalidateFilter()`. Both the UI picker and **existing live Pi sessions** adopt the new filter immediately; if `/model` reports pending settings, `SessionHandle.optionsPending` applies on the next turn.
   - Custom providers/models in `~/.pi/agent/models.json`, Pi packages, `pi` upgrades, or `auth.json` changes refresh the picker on `config.toml` reload (and `pi-extension.ts` reloads `modelRegistry` on stat changes before turns), but `PiCatalog.available` on an existing `PiSession` is captured at startup — existing sessions need a new Pi process to switch into newly added models.
   - Startup-pinned sections (`[pi.acp]`, `[runtime]`, `[server.proxy]`, `[hosts.*]`) require a service restart (deploy skill).
3. **Antigravity ACP stale cache:** YAAT runs Pi with `PI_OFFLINE=1` by default and seeds `<instance>/state/pi-home/models-store.json` as an independent regular file only when absent (not a symlink). Refreshing the host `~/.pi/agent/models-store.json` alone will not update an existing managed copy — refresh or sync `<instance>/state/pi-home/models-store.json` with online discovery and verify the ACP runtime per the [deployment manual](../../../docs/DEPLOY.md#optional-antigravity-acp-runtime); a catalog entry alone does not prove runtime readiness.
4. **Diagnostics:** Check the picker and **# → Service diagnostics** (`GET /api/diagnostics`, which surfaces `pi_models_filtered` when `enabledModels` excludes every discovered model). `./scripts/yaat-service.sh doctor --json` checks local startup inputs only and does not verify the live catalog.

## Native Codex

`service/src/config/codex-binary.ts` resolves the platform binary from the **exact** `@openai/codex` pinned in `service/package.json` — never `codex` on `PATH`, because the experimental `app-server` protocol moves with the binary.

1. **Check account/CLI support:** Read `~/.codex/models_cache.json` (`slug`, `display_name`, `default_reasoning_level`, `supported_reasoning_levels`, `visibility`, `client_version`). Only `visibility: "list"` entries belong in the picker.
2. **Bump `@openai/codex` if needed:** `npm install -w service --save-exact @openai/codex@<version>`, diff `codex app-server generate-ts --experimental --out <dir>` against `service/src/session/codex-rpc.ts`, and re-record affected Codex fixtures (capture-sdk skill).
3. **Edit `service/src/config/presets.ts`:**
   - `MODEL_OPTIONS` exposes only curated `[1m]` variants (empty without `codexBinary()`, hidden when unauthenticated).
   - `codexModelId()` strips `[1m]`; `[1m]` entries set `contextWindow: 872_000` (`model_context_window`); `fastTier: "priority"` backs `/fast`.
   - Keep non-`[1m]` base slugs and retired IDs in `LEGACY_MODELS` so existing agents retain resume, effort, and window metadata off the picker.
4. **Verify:** Run one `npm run smoke:codex -- <slug> [effort]` (spends account quota — never loop or parallelize) and update `service/tests/unit/presets.test.ts`. A live restart requires separate permission (deploy skill).
