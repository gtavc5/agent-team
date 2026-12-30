import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicText } from "../storage/atomic-write";
import { acpProfileLayout, ensurePrivateDir, restrictPrivateFile } from "../storage/layout";
import { applyAgySpawnEnv, inspectAcpRuntime } from "./agy";
import { syncAgyLogin } from "./auth";
import { AntigravityAcpError } from "./primitives/errors";
import {
  DEFAULT_EXCLUDED_BUILTIN_SKILLS,
  loadConfig,
  resolvePiAgentDir,
} from "./primitives/config";
import { ACP, ACP_MCP_TIMEOUT_SECONDS, ACP_PREPARE_STEP } from "./primitives/constants";
import { resolveNodeBinary, resolveSupervisorEntry } from "./acp/process";
import { nativeAgyPermissionPolicy } from "./acp/native-cli";
import type { PermissionMode } from "./primitives/config";
import { EAGER_TOOLS } from "./mcp/gateway";

function shellArg(value: string) {
  return process.platform === "win32" ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
}

export function configureAgyHome(
  home: string,
  dist: string,
  node: string,
  excludedBuiltinSkills: readonly string[] = DEFAULT_EXCLUDED_BUILTIN_SKILLS,
) {
  const dir = path.join(home, "config");
  ensurePrivateDir(dir, home);
  function config(name: string, value: unknown) {
    const file = path.join(dir, name);
    restrictPrivateFile(file, home);
    const text = `${JSON.stringify(value, null, 2)}\n`;
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) writeAtomicText(file, text);
  }
  config("mcp_config.json", {
    mcpServers: {
      "pi-bridge": {
        command: node,
        args: [path.join(dist, "agy-mcp-stdio.mjs")],
        timeoutSeconds: ACP_MCP_TIMEOUT_SECONDS,
        tools: Object.fromEntries(EAGER_TOOLS.map((name) => [name, { eager: true }])),
      },
    },
  });
  const command = [node, path.join(dist, "agy-hook.mjs")].map(shellArg).join(" ");
  config("hooks.json", {
    "yaat-panel-tool-guard": {
      PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command }] }],
    },
  });
  // Top-level `exclude` with segment-anchored `/builtin/skills/<dir>` suffixes filters only
  // agy's bundled skills without touching workspace `.agents/skills/` or triggering extra scans.
  const exclude = [
    ...new Set(
      excludedBuiltinSkills
        .map((name) => name.trim())
        .filter((name) => name && name !== "." && name !== ".." && !/[/\\\r\n\0]/.test(name))
        .map((name) => `/builtin/skills/${name}`),
    ),
  ];
  if (exclude.length > 0) {
    config("skills.json", { exclude });
  } else {
    fs.rmSync(path.join(dir, "skills.json"), { force: true });
  }
}

export function prepareAgy(signal?: AbortSignal) {
  const home = acpProfileLayout(resolvePiAgentDir()).acpGeminiDir;
  signal?.throwIfAborted();
  const runtime = inspectAcpRuntime();
  if (runtime.error === ACP_PREPARE_STEP) throw new AntigravityAcpError("spawn", runtime.error);
  const credentialId = syncAgyLogin(home, process.env);
  configureAgyHome(
    home,
    path.dirname(resolveSupervisorEntry()),
    resolveNodeBinary(),
    loadConfig().excludedBuiltinSkills,
  );
  return { command: runtime.value, credentialId, home };
}
export type AgySession = ReturnType<typeof prepareAgy>;

export function agyLaunch(
  session: AgySession,
  mode: PermissionMode,
  childEnv?: NodeJS.ProcessEnv,
  piSessionId?: string,
) {
  const { command, home } = session;
  const args = ["acp", "--app-data-dir", ACP, "--gemini-dir", home];
  if (nativeAgyPermissionPolicy(mode).skipPermissions) args.push("--dangerously-skip-permissions");
  const env: NodeJS.ProcessEnv = { ...process.env, GEMINI_HOME: home };
  delete env.YAAT_MCP_BRIDGE_URL;
  delete env.YAAT_MCP_BRIDGE_TOKEN;
  // Foreground subagents can share the Pi process. Only the owning session
  // promotes the inherited shared endpoint to an observed proxy route.
  if (
    piSessionId &&
    piSessionId === env.YAAT_CCPA_OWNER &&
    env.YAAT_CCPA_ROUTE_URL &&
    env.PI_SUBAGENT_CHILD !== "1"
  )
    env.AGY_ACP_CCPA_BASE_URL = env.YAAT_CCPA_ROUTE_URL;
  delete env.YAAT_CCPA_OWNER;
  delete env.YAAT_CCPA_ROUTE_URL;
  if (env.AGY_ACP_CCPA_BASE_URL) args.push("--cloud_code_endpoint", env.AGY_ACP_CCPA_BASE_URL);
  return { nativeCli: { command, args }, env: applyAgySpawnEnv({ ...env, ...childEnv }) };
}
