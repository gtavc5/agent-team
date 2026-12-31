// Absorbed from pi-antigravity-acp-provider (f31079b).
// Copyright (c) 2026 pi-gemini-acp-provider contributors. Licensed under the MIT License (see ./LICENSE).
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Message, Model } from "@earendil-works/pi-ai";
import { resolveAcpModelId } from "./primitives/models";

import { inspectAcpRuntime } from "./agy";
import { forkOrigin } from "./acp/fork";
import type { AcpSessionStore } from "./acp/session-store";
import { permissionModeLabel } from "./primitives/config";
import { ACP_PROTOCOL_VERSION, ACP_SDK_VERSION, PACKAGE_VERSION } from "./primitives/constants";
import {
  PERMISSION_RESULT_KIND,
  PERMISSION_TOOL_NAME,
  type AntigravityConnectionFactory,
  type PermissionToolResult,
} from "./runtime";
import { acquireSharedRuntime, releaseSharedRuntime } from "./shared-runtime";
import { completeAntigravityArguments } from "./command-completions";
import { acpMemory, readContinuity, verifiedProjection } from "./primitives/continuity";
import { omitNativeWorkspacePrompt } from "./workspace-prompt";
import { registerCompaction } from "./compaction";

export default function antigravityAcpExtension(pi: ExtensionAPI): void {
  registerAntigravityAcp(pi);
}

export function registerAntigravityAcp(
  pi: ExtensionAPI,
  connectionFactory?: AntigravityConnectionFactory,
  sessionStore?: AcpSessionStore,
): void {
  const shared = acquireSharedRuntime(connectionFactory, sessionStore);
  const { runtime, provider } = shared;
  pi.registerProvider(provider);
  registerCompaction(pi, runtime);

  pi.events.on("yaat:acp-replay", (data) => {
    const request = data as {
      sessionId: string;
      model: Model<"antigravity-acp">;
      projected: Message[];
      signal?: AbortSignal;
      continuation?: ReturnType<typeof runtime.replayContinuation>;
    };
    const level = pi.getThinkingLevel();
    const modelId = resolveAcpModelId(request.model, level === "off" ? undefined : level);
    request.continuation = runtime.replayContinuation(
      request.sessionId,
      request.model,
      modelId,
      request.projected,
      request.signal,
    );
  });

  function helperLoadout(names: string[], providerId: string | undefined): string[] {
    const helpers = [PERMISSION_TOOL_NAME];
    const registered = providerId === provider.id ? pi.getAllTools() : [];
    const required = helpers.filter(
      (name) =>
        registered.some((tool) => tool.name === name) &&
        (name !== PERMISSION_TOOL_NAME || runtime.getPermissionMode() !== "yolo"),
    );
    const next = names.filter((name) => !helpers.includes(name) || required.includes(name));
    for (const name of required) if (!next.includes(name)) next.push(name);
    return next.length === names.length && next.every((name, index) => name === names[index])
      ? names
      : next;
  }

  function syncHelperTools(providerId: string | undefined): void {
    const active = pi.getActiveTools();
    const next = helperLoadout(active, providerId);
    if (next !== active) pi.setActiveTools(next);
  }

  pi.registerTool({
    name: PERMISSION_TOOL_NAME,
    exposure: "model-only",
    defaultActive: false,
    label: "Antigravity ACP Permission",
    description:
      "Presents an Antigravity ACP permission request to the user. Only call IDs emitted by the provider are valid.",
    parameters: Type.Object({ requestId: Type.String({ minLength: 1, maxLength: 128 }) }),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const request = runtime.getPermission(params.requestId);
      if (!request)
        throw new Error("This Antigravity permission request is missing, expired, or already used");
      const labels = request.options.map(
        (option, index) => `${index + 1}. ${option.label} [${option.kind.replaceAll("_", " ")}]`,
      );
      let selected: string | undefined;
      try {
        selected = await ctx.ui.select(request.title, labels);
      } catch {
        // Print/RPC/headless modes deny when no interactive selector is available.
      }
      const selectedIndex = selected === undefined ? -1 : labels.indexOf(selected);
      const optionId = selectedIndex < 0 ? undefined : request.options[selectedIndex]?.id;
      const details: PermissionToolResult = {
        kind: PERMISSION_RESULT_KIND,
        requestId: request.id,
        ...(optionId === undefined ? {} : { optionId }),
        cancelled: optionId === undefined,
      };
      return {
        content: [
          {
            type: "text",
            text:
              optionId === undefined
                ? "Permission denied."
                : `Permission decision recorded: ${selected}`,
          },
        ],
        details,
      };
    },
  });

  const commandDefinition = {
    description: "Inspect or configure Google Antigravity ACP",
    getArgumentCompletions: completeAntigravityArguments,
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const command = args.trim() || "doctor";
      const verbose = command === "doctor --verbose";
      if (command !== "doctor" && command !== "status" && !verbose) {
        ctx.ui.notify("Usage: /antigravity-acp [doctor|status]", "warning");
        return;
      }
      const acp = inspectAcpRuntime();
      const snapshot = await runtime.snapshot(verbose);
      const runtimeInfo = [
        `Runtime: native agy CLI; ACP SDK ${ACP_SDK_VERSION}, protocol ${ACP_PROTOCOL_VERSION}`,
        `Antigravity server: ${acp.value || "not found"}`,
        `Local authentication: ${acp.error ?? "present (not verified online)"}`,
      ];
      ctx.ui.notify(
        [
          `Antigravity ACP provider ${PACKAGE_VERSION}`,
          ...runtimeInfo,
          `Requested permission mode: ${permissionModeLabel(snapshot.permissionMode)}`,
          `Tool activity mode: ${snapshot.toolActivityMode}`,
          `Active bindings: ${snapshot.bindings}`,
          formatMetrics(snapshot.metrics),
          ...snapshot.processes.flatMap((item) => [
            `• pid=${item.pid ?? "?"} generation=${item.generation} model=${item.modelId}${item.observedContextSize ? ` contextSize=${item.observedContextSize}` : ""} confirmedMode=${item.confirmedPermissionMode} acpMode=${item.confirmedAcpModeId} alive=${item.alive} restored=${item.restored} agent=${item.agentVersion ?? "?"} piBridge=${item.piBridge} permission=${item.waitingForPermission} tools=${item.waitingForTools} ignoredStdoutNoise=${item.ignoredStdoutNoiseLines}`,
            `  omitted Pi tools: ${item.omittedTools.length ? item.omittedTools.map((tool) => `${tool.name} (${tool.reason})`).join("; ") : "none"}`,
            ...(verbose && item.stderrTail ? [`  stderr (redacted): ${item.stderrTail}`] : []),
            ...(item.diagnosticsPath ? [`  diagnostics: ${item.diagnosticsPath}`] : []),
          ]),
        ].join("\n"),
        "info",
      );
    },
  };
  pi.registerCommand("antigravity-acp", commandDefinition);
  pi.registerCommand("gemini-acp", {
    ...commandDefinition,
    description: "Deprecated alias for /antigravity-acp",
  });

  function bindSession(ctx: ExtensionContext) {
    const id = ctx.sessionManager.getSessionId();
    runtime.setSessionUi(id, {
      get memory() {
        return ctx.sessionManager.getSessionId() === id ? acpMemory(pi, id) : undefined;
      },
      projection: async (messages, signal) => {
        if (ctx.sessionManager.getSessionId() !== id) return {};
        const task = ctx.sessionManager.getBranch().some((e) => e.type === "compaction");
        const live = await readContinuity(
          pi,
          messages,
          task,
          signal ?? new AbortController().signal,
        );
        return verifiedProjection(messages, live);
      },
      notify: (message, level) => ctx.ui.notify(message, level),
      setRetryStatus: (status) => ctx.ui.setStatus("antigravity-acp-retry", status),
    });
    syncHelperTools(ctx.model?.provider);
  }

  pi.on("session_start", (_event, ctx) => {
    bindSession(ctx);
    runtime.setSessionCwd(
      ctx.sessionManager.getSessionId(),
      ctx.cwd,
      forkOrigin(ctx.sessionManager),
    );
    // The name alone does not say which bash runs: an extension can replace it with other units.
    runtime.setSessionBuiltinTools(ctx.sessionManager.getSessionId(), (name) => {
      try {
        return pi
          .getAllTools()
          .some((tool) => tool.name === name && tool.sourceInfo?.path === `builtin:${name}`);
      } catch {
        return false;
      }
    });
  });

  pi.on("turn_end", (event, ctx) => {
    if (event.message.role === "assistant" && event.message.stopReason === "stop")
      runtime.settleForkAnchor(
        ctx.sessionManager.getSessionId(),
        event.messageEntryId,
        event.message,
      );
  });

  pi.on("model_select", (event) => syncHelperTools(event.model.provider));
  pi.on("before_agent_start", (event, ctx) => {
    bindSession(ctx);
    const options = event.systemPromptOptions;
    if (ctx.model?.provider === provider.id) omitNativeWorkspacePrompt(ctx.cwd, options);
    if (options?.selectedTools) {
      options.selectedTools = helperLoadout(options.selectedTools, ctx.model?.provider);
    }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    await runtime.closeSession(ctx.sessionManager.getSessionId());
    await releaseSharedRuntime(shared, event.reason);
  });
}

function formatMetrics(metrics: {
  totals: {
    turns: number;
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
  latestQuota?: {
    remaining?: number;
    limit?: number;
    resetAt?: string;
    tier?: string;
    model?: string;
  };
}): string {
  const totalTokens =
    metrics.totals.input +
    metrics.totals.output +
    metrics.totals.cacheRead +
    metrics.totals.cacheWrite;
  const quota = metrics.latestQuota;
  return [
    `Usage this process: turns=${metrics.totals.turns} tokens=${totalTokens} input=${metrics.totals.input} output=${metrics.totals.output} reasoning=${metrics.totals.reasoning} cacheRead=${metrics.totals.cacheRead}`,
    ...(quota
      ? [
          `Latest quota: remaining=${quota.remaining ?? "unknown"}/${quota.limit ?? "unknown"} reset=${quota.resetAt ?? "unknown"} tier=${quota.tier ?? "unknown"} model=${quota.model ?? "unknown"}`,
        ]
      : []),
  ].join("\n");
}
