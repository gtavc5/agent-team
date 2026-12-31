import { FALLBACK_MODELS, restoreModels } from "../../acp-provider/primitives/models";
import {
  ACP,
  ACP_MCP_TIMEOUT_SECONDS,
  PI_ACP_PACKAGE,
  DEFAULT_BINDING_IDLE_MS,
} from "../../acp-provider/primitives/constants";

export {
  bodyDigest,
  summaryGuidance,
  verifiedProjection,
  historyKey,
  registerContinuity,
  registerAcpMemory,
  readContinuity,
  type PiContinuity,
} from "../../acp-provider/primitives/continuity";
export {
  ACP_COMPACTION_FAILURE,
  ACP_REPLAY_BUDGET_FAILURE,
} from "../../acp-provider/primitives/constants";
export { collectNativeFiles } from "../../acp-provider/acp/events";

const instructions = [
  "When pi_panel_tool is available on pi-bridge, use its describe and call actions to access the panel tools listed there.",
  "For Pi delegation, use `subagent` as `pi_subagent` on pi-bridge (`mcp_pi-bridge_pi_subagent`) instead of native `invoke_subagent`.",
  "Images, audio, video and PDFs read in the main session add to every request until compaction. Delegate large or repeated media inspections to a Pi subagent for a text summary, or suggest /compact afterward.",
  "You MUST NOT call `ask_question`. The panel cannot answer ACP elicitation requests, so calling it can stall or drop the interaction. Use pi_ask_questions on the pi-bridge MCP server for blocking decisions and authorization. If unavailable, ask clearly in plain text and end your turn. Wait for an explicit answer before dependent actions.",
  "You MUST NOT use `schedule` (one-shot timers or `IsDaemon=false` cron polling), or wait or poll in the background to keep the current ACP turn open for external results such as CI, builds, deployments, or long commands. The panel locks user follow-ups during an ACP turn and cannot show native timer state. Report the current status and end your turn.",
].join("\n\n");

export const bundledProvider = {
  id: ACP,
  packageName: PI_ACP_PACKAGE,
  idleMs: DEFAULT_BINDING_IDLE_MS,
};

const native = {
  ownsCompaction: false,
  ownsUsage: false,
  stateful: false,
  nativeLimitReset: true,
  variantEfforts: false,
  explicitSteer: false,
  toolTimeoutSeconds: undefined,
  instructions: undefined,
};
const bundled = {
  ownsCompaction: true,
  ownsUsage: true,
  stateful: true,
  nativeLimitReset: false,
  variantEfforts: true,
  explicitSteer: true,
  toolTimeoutSeconds: ACP_MCP_TIMEOUT_SECONDS - 10,
  instructions,
};

export function providerCapabilities(id: unknown, api?: unknown) {
  return id === ACP || api === ACP ? bundled : native;
}
export function allowsBoundarySteer(id: string, extensionLoaded: boolean) {
  return !providerCapabilities(id).explicitSteer || extensionLoaded;
}

// Pi 1.11 bails out before session_before_compact when its character
// estimate finds no cut. Only let the bundled provider choose its own
// retention. It restores the normal recent-token target inside the hook.
export function acpCompactionSettings(stored: unknown[] = []) {
  const ids = [...FALLBACK_MODELS, ...restoreModels(stored)].flatMap((m) => [
    m.id,
    ...Object.values(m.thinkingLevelMap ?? {}).filter((v): v is string => typeof v === "string"),
  ]);
  return {
    modelOverrides: Object.fromEntries(ids.map((id) => [`${ACP}/${id}`, { keepRecentTokens: 1 }])),
  };
}

// The tsx service entry also imports this adapter under CommonJS. Only the
// ESM Pi extension can load the renderer and its import-only Pi AI package.
export const acpPromptRenderer = async () =>
  (await import("../../acp-provider/stream/context")).buildPromptParts;
