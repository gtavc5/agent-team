import { dependencies } from "../../../package.json";

export const PACKAGE_VERSION = "0.1.26";
export const ACP_SDK_VERSION = dependencies["@agentclientprotocol/sdk"];
export const ACP_PROTOCOL_VERSION = 1;
export const ACP = "antigravity-acp";
export const PI_ACP_PACKAGE = "pi-antigravity-acp-provider";
export const ACP_PREPARE_STEP =
  "Install or upgrade agy to >= 1.6.4 and run agy login as the YAAT service user.";
export const login = "Run agy login as the YAAT service user or set GEMINI_API_KEY.";
export const ACP_MCP_TIMEOUT_SECONDS = 1800;
export const PERMISSION_TOOL_NAME = "antigravity_acp_permission";
export const PERMISSION_RESULT_KIND = "pi-antigravity-acp-permission-v1";
export const ACP_COMPACTION_FAILURE = "Antigravity compaction failed: ";
export const ACP_REPLAY_BUDGET_FAILURE =
  "The retained conversation and continuation cannot fit in the ACP replay budget.";
export const ERROR_DIAGNOSTIC_TYPE = "antigravity-acp:error";
export const DEFAULT_MAX_BINDINGS = 4;
export const DEFAULT_BINDING_IDLE_MS = 5 * 60_000;
