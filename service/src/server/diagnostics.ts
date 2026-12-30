import { sameLogicalModel } from "../../../shared/models";
import type { DiagnosticIssue } from "../session/model-selection";
import { yaatLayout } from "../storage/layout";
import { MISSING_AFSCTOOL, resolveAfsctool } from "../storage/apfs-compress";
import { findExecutable } from "../config/runtime";
import { hostPaths } from "../storage/host-paths";

import type { AppConfig } from "../config/config";
import type { ProxyHealth } from "../acp-proxy/metrics";
import type { BrowserBridgeDiagnosticsSummary } from "./browser-bridge";
import { discoverLocalPiPackages, packageName } from "../session/pi-agent-home";
import type { ModelDiscoverySnapshot } from "./model-discovery";
import { inspectAcpRuntime } from "../acp-provider/agy";
import { ACP_PREPARE_STEP, PI_ACP_PACKAGE } from "../acp-provider/primitives/constants";

export interface RuntimeReport {
  facts: Record<string, { value: string; source: string }>;
  issues: DiagnosticIssue[];
  ccpaProxy: ProxyHealth | null;
}

const fact = (value: string, source: string) => ({ value, source });

export function runtimeReport(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
): RuntimeReport {
  const config = yaatLayout(baseDir).configFile;
  const pi = env.YAAT_PI_BIN ?? findExecutable("pi", env);
  const report: RuntimeReport = {
    facts: {
      config: fact(config, env.AGENT_TEAM_BASE_DIR ? "AGENT_TEAM_BASE_DIR" : "base directory"),
      node: fact(
        `${process.execPath} (${process.version})`,
        env.YAAT_RUNTIME_PINS ?? "running process",
      ),
      pi: fact(
        pi ?? "not found",
        env.YAAT_RUNTIME_PINS ?? (env.YAAT_PI_BIN ? "YAAT_PI_BIN" : "PATH"),
      ),
      acpRemoteAuth: fact(
        "unverified offline",
        "no ACP request or token refresh performed by diagnostics",
      ),
    },
    issues: [],
    ccpaProxy: null,
  };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    const source = env[key.toLowerCase()] ? key.toLowerCase() : env[key] ? key : undefined;
    report.facts[key] = {
      value: source ? "set (redacted)" : "unset",
      source: source ?? "process environment",
    };
  }
  return report;
}

export function serviceReport(
  baseDir: string,
  config: AppConfig,
  discovery: ModelDiscoverySnapshot | undefined,
  env = process.env,
  ccpaProxy: ProxyHealth | null = null,
  platform: NodeJS.Platform = process.platform,
  browserBridge?: BrowserBridgeDiagnosticsSummary | null,
): RuntimeReport {
  const report = runtimeReport(baseDir, env);
  report.ccpaProxy = ccpaProxy;
  const settings = config.pi.acp;
  const acpExcluded = config.pi.exclude_packages?.some(
    (entry) => packageName(entry) === PI_ACP_PACKAGE,
  );

  report.facts.models = discovery
    ? {
        value: String(discovery.models.length),
        source: "Pi catalog and native Codex account probe",
      }
    : { value: "unverified offline", source: "no backend or extension started by preflight" };
  report.facts.acpPermissions = {
    value: settings?.permissions ?? "yolo",
    source: settings?.permissions ? "config.toml: pi.acp.permissions" : "YAAT default",
  };
  if (discovery)
    report.facts.defaultModel = {
      value: discovery.defaultModel ?? "none",
      source:
        discovery.defaultModel &&
        sameLogicalModel(config.projects.model, discovery.defaultModel) &&
        !discovery.issues.some((issue) => issue.code === "configured_model_unavailable")
          ? "config.toml: projects.model"
          : "available model catalog",
    };

  const hostHome = hostPaths(env).piAgent;
  let packages: ReturnType<typeof discoverLocalPiPackages> | undefined;
  try {
    packages = discoverLocalPiPackages(hostHome, config.pi.packages, config.pi.exclude_packages);
  } catch {
    report.issues.push({
      stage: "pi-local",
      code: "pi_package_resolution_failed",
      value: "unable to read Pi settings or resolve configured local packages",
      source: hostHome,
      impact:
        "Pi may not start with these packages. This does not prevent the panel from starting.",
      nextStep: "Check host Pi settings and the package paths in config.toml.",
    });
  }
  if (settings?.ignoredBinary) {
    report.issues.push({
      severity: "warning",
      stage: "config",
      code: "acp_binary_ignored",
      value: "ignored",
      source: "config.toml: pi.acp.binary",
      impact: "YAAT no longer uses a configured ACP wrapper. It uses the agy CLI.",
      nextStep: "Remove binary from [pi.acp].",
    });
  }
  if (
    !acpExcluded &&
    (packages?.piAntigravityEntryPath ||
      settings ||
      discovery?.models.some((m) => m.id.startsWith("antigravity-acp/")))
  ) {
    const acp = inspectAcpRuntime(env);
    report.facts.acpReadiness = {
      value: acp.ready ? "ready" : "not ready",
      source: "offline agy version and local auth checks",
    };
    report.facts.acpRuntime = { value: acp.value || "not found", source: acp.source };
    if (!acp.ready) {
      report.issues.push({
        stage: "acp",
        code: "acp_not_ready",
        value: "not ready",
        source: acp.source,
        impact: "ACP prompts and quota are blocked. Other configured providers can still be used.",
        nextStep: acp.error ?? ACP_PREPARE_STEP,
      });
    }
  }

  if (config.browser) {
    const transport = config.browser.socket ? "socket" : "tcp";
    if (browserBridge?.bindError) {
      report.facts.browserBridge = fact(
        `bind failed on port ${config.browser.port} (${browserBridge.bindError.code ?? "error"})`,
        "config.toml: browser",
      );
      report.issues.push({
        severity: "warning",
        stage: "browser",
        code: "browser_bridge_bind_failed",
        value: `port ${config.browser.port} (${browserBridge.bindError.code ?? "bind failed"})`,
        source: "config.toml: browser.port",
        impact: "Remote browser bridge is unavailable; other YAAT features continue working.",
        nextStep: `Free port ${config.browser.port} or change [browser].port in config.toml and restart YAAT.`,
      });
    } else if (browserBridge?.port) {
      report.facts.browserBridge = fact(
        `listening on 127.0.0.1:${browserBridge.port} (${transport})`,
        "config.toml: browser",
      );
    } else {
      report.facts.browserBridge = fact(
        `configured (port ${config.browser.port}, ${transport})`,
        "config.toml: browser",
      );
    }
  } else {
    report.facts.browserBridge = fact("unconfigured", "config.toml");
  }

  for (const [key, value] of Object.entries(config.server.proxy ?? {}))
    report.facts[key.toUpperCase()] = {
      value: value ? "set (redacted)" : "unset",
      source: `config.toml: server.proxy.${key}`,
    };
  if (platform === "darwin") {
    const afsctool = resolveAfsctool({ platform, env });
    report.facts.apfsCompression = fact(
      afsctool ?? "not found",
      afsctool ? "afsctool" : "PATH / Homebrew",
    );
    if (!afsctool) {
      report.issues.push({
        severity: "warning",
        stage: "storage",
        value: "not found",
        source: "PATH / Homebrew",
        ...MISSING_AFSCTOOL,
      });
    }
  }
  report.issues.push(...(discovery?.issues ?? []));

  return report;
}

export function formatReport(report: RuntimeReport): string {
  return [
    ...Object.entries(report.facts).map(([key, fact]) => `${key}: ${fact.value} [${fact.source}]`),
    ...(report.ccpaProxy
      ? Object.entries(report.ccpaProxy).map(
          ([key, value]) => `ccpaProxy.${key}: ${JSON.stringify(value)}`,
        )
      : ["ccpaProxy: not running"]),
    ...report.issues.map(
      (issue) =>
        `\n${issue.severity === "info" ? "[info] " : ""}[${issue.stage}/${issue.code}] ${issue.value ?? "—"} (${issue.source})\n${issue.impact}\nNext: ${issue.nextStep}`,
    ),
  ].join("\n");
}
