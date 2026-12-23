import {
  ACP,
  ACP_MCP_TIMEOUT_SECONDS,
  PI_ACP_PACKAGE,
  DEFAULT_BINDING_IDLE_MS,
} from "../../acp-provider/primitives/constants";

export { collectNativeFiles } from "../../acp-provider/acp/events";

const instructions = [
  "When pi_panel_tool is available on pi-bridge, use its describe and call actions to access the panel tools listed there.",
  "For Pi delegation, use `subagent` as `pi_subagent` on pi-bridge (`mcp_pi-bridge_pi_subagent`) instead of native `invoke_subagent`.",
  "Images, audio, video and PDFs read in the main session add to every request until compaction. Delegate large or repeated media inspections to a Pi subagent for a text summary, or suggest /compact afterward.",
  "You MUST NOT call `ask_question`. The panel cannot answer ACP elicitation requests, so calling it can stall or drop the interaction. Use pi_ask_questions on the pi-bridge MCP server for blocking decisions and authorization. If unavailable, ask clearly in plain text and end your turn. Wait for an explicit answer before dependent actions.",
  "You MUST NOT use `schedule` (one-shot timers or `IsDaemon=false` cron polling), or wait or poll in the background to keep the current ACP turn open for external results such as CI, builds, deployments, or long commands. While an ACP turn stays open, the panel locks the session's message queue, blocking user follow-ups and worker reports, and does not surface native timer state. Report the current status and end your turn to return control. If you are the project lead and ongoing waiting or follow-up is authorized, hand it off to a worker via `start_session` or `manage_session` with action message and end your turn; the panel delivers the worker's result asynchronously.",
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
