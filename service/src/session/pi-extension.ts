import {
  convertToLlm,
  createBashToolDefinition,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { once } from "node:events";
import { Errors } from "typebox/value";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { statelessPiReplay } from "./pi-token-estimate";
import type { MemoryRequest, MemoryPlan } from "./panel-tools";
import {
  projectPiMemory,
  projectStatelessContext,
  replayNeedsCompaction,
} from "./pi-replay-context";
import piCompactLow from "./pi-compact-low";
import piBashTimeout from "./pi-bash-timeout";
import piTransientRetry from "./pi-transient-retry";
import { PanelSocket, type ToPi } from "./panel-socket";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { READ_ONLY_PI_TOOLS } from "../../../shared/aside";
import { oauthAdapters, type OAuthQuotaContext } from "../quota/oauth";
import { QuotaAdapterRegistry } from "../quota/registry";
import type { QuotaWindow } from "../quota/schema";
import {
  acpPromptRenderer,
  registerContinuity,
  registerAcpMemory,
  readContinuity,
  verifiedProjection,
  type PiContinuity,
  providerCapabilities,
  allowsBoundarySteer,
  bundledProvider,
} from "./acp/capabilities";

import type * as Wire from "./panel-dispatch";
import { row as object } from "./lf-json";
import { childCompletion, childStarted, foregroundCompletion } from "./panel-dispatch";
import { futureReset, headerReset, isRateLimitError, notRecoverable } from "../quota/reset";
import * as recovery from "./pi-recovery";
import { GOOGLE_AI_ULTRA, piUltraLimit } from "./pi-ultra-limit";
import { buildSubagentDelegationPolicy } from "./pi-subagents-policy";
import type { PiSubagentsDelegation } from "../config/config";
import { hostPaths } from "../storage/host-paths";
import {
  buildPanelGatewayDescription,
  detectPanelRole,
  FOLDABLE_SUBAGENT_TOOLS,
  PANEL_GATEWAY_PARAMETERS,
  PANEL_GATEWAY_TOOL_NAME,
  resolveFoldedToolCall,
  type FoldedToolEntry,
} from "./pi-panel-folding";
import { filterRoleSkills } from "./pi-skill-filter";

type QuotaContext = OAuthQuotaContext;
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type ToolMode = "deferred_search" | "folded_gateway" | "acp_bridge";
const bus = "subagents:rpc:v1";
const resetLabel = ({ resetsAt }: QuotaWindow) =>
  resetsAt ? ` (resets ${new Date(resetsAt).toISOString()})` : "";

function supportsToolActivation(model: ExtensionContext["model"]) {
  const compat = object(model?.compat);
  if (compat.supportsMidConvoSystemMessages !== true) return false;
  switch (model?.api) {
    case "anthropic-messages":
      return compat.supportsMidConvoToolChanges === true;
    case "openai-completions":
      return compat.supportsMidConvoToolAdditions === true;
    case "openai-responses":
    case "openai-codex-responses":
    case "azure-openai-responses":
      return compat.supportsAdditionalTools === true || compat.supportsToolSearch === true;
    default:
      return false;
  }
}

function registryFingerprint(agentDir: string | undefined) {
  if (!agentDir) return;
  try {
    return ["auth.json", "models.json"]
      .map((name) => {
        const stat = statSync(join(agentDir, name), { throwIfNoEntry: false });
        return stat ? `${stat.mtimeMs}:${stat.size}` : "missing";
      })
      .join("/");
  } catch {
    // An inaccessible path isn't evidence of a change.
  }
}

async function registerChildExtensions(root: string, sessionId: string, acpEntry?: string) {
  const module = pathToFileURL(join(root, "bundle/required-child-extensions.js"));
  // @ts-expect-error The service checks CommonJS types, but esbuild emits this entry as ESM.
  const base = import.meta.url;
  const extensions = ["bash-timeout", "transient-retry", "compact-low"].map((name) => ({
    id: `yaat-${name}`,
    path: realpathSync.native(fileURLToPath(new URL(`./pi-${name}.mjs`, base))),
  }));
  if (acpEntry) extensions.push({ id: bundledProvider.id, path: realpathSync.native(acpEntry) });
  const options = { sessionId, extensions };
  type Register = (opts: typeof options) => { dispose(): void };
  const api = (await import(module.href)) as { registerRequiredChildExtensions: Register };
  return api.registerRequiredChildExtensions(options);
}

// A surviving ACP conversation sends only its delta. After a provider switch
// or an unacknowledged checkpoint, budget the full rebuild before the write
// fence, then check the newly persisted projection with the same pending text.
async function acpReplayNeedsCompaction(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  target: string,
  pending: string[],
  requestSignal?: AbortSignal,
  restoreTimeoutMs?: number,
) {
  const model = ctx.model;
  if (
    model?.provider !== bundledProvider.id ||
    model.api !== bundledProvider.id ||
    `${model.provider}/${model.id}` !== target
  )
    throw new Error("Pi model changed before ACP replay estimation");
  const branch = ctx.sessionManager.getBranch();
  if (!pending.length && branch.at(-1)?.type !== "compaction") return false;
  const projected = convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
  const messages = projected.filter((m) => m.role !== "system");
  if (!messages.length) return false;
  const systemPrompt = getCurrentSystemPrompt(projected) || ctx.getSystemPrompt();
  const signal =
    requestSignal && ctx.signal
      ? AbortSignal.any([requestSignal, ctx.signal])
      : (requestSignal ?? ctx.signal);
  const live = await readContinuity(
    pi,
    messages,
    branch.some((e) => e.type === "compaction"),
    signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000),
  );
  const last = messages
    .slice()
    .reverse()
    .find((m) => m.role === "assistant");
  for (const content of pending) messages.push({ role: "user", content, timestamp: 0 });
  const buildPromptParts = await acpPromptRenderer();
  const projection = verifiedProjection(messages, live);
  // Check cold replay first (pure CPU): short sessions never need to probe or
  // restore an ACP binding early just to decide whether compaction is required.
  try {
    buildPromptParts({ messages, systemPrompt }, true, undefined, undefined, 0, "", projection);
    return false;
  } catch (error) {
    if (object(error).code !== "overflow") throw error;
  }
  if (pending.length && last?.provider === model.provider && last.model === model.id) {
    // A host that omitted the restore budget only waits 3s for the whole check.
    // It can still use a live delta. Leave cold recovery to its compact RPC.
    let restoreSignal: AbortSignal | undefined;
    if (restoreTimeoutMs !== undefined) {
      const timeout = AbortSignal.timeout(Math.max(1, restoreTimeoutMs));
      restoreSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    }
    const probe = {
      sessionId: ctx.sessionManager.getSessionId(),
      model,
      projected,
      signal: restoreSignal,
      continuation: undefined as
        Promise<{ unseenStart: number; update: string } | undefined> | undefined,
    };
    pi.events.emit("yaat:acp-replay", probe);
    const warm = await probe.continuation;
    if (warm) {
      try {
        buildPromptParts(
          { messages, systemPrompt },
          false,
          warm.unseenStart,
          undefined,
          0,
          warm.update,
          projection,
        );
        return false;
      } catch (error) {
        if (object(error).code !== "overflow") throw error;
      }
    }
  }
  // Pi suppresses compact altogether when the leaf is a checkpoint.
  // Record this failed rebuild without appending the unsent prompt.
  const leaf = branch.at(-1);
  if (leaf?.type === "compaction")
    pi.appendEntry("yaat-acp-replay-overflow", { checkpoint: leaf.id });
  return true;
}

export default function piExtension(pi: ExtensionAPI) {
  piCompactLow(pi);
  piBashTimeout(pi);
  piTransientRetry(pi);
  const registry = new QuotaAdapterRegistry<QuotaContext>(oauthAdapters());
  const quota = ({ modelRegistry }: ExtensionContext): QuotaContext => ({
    hasOAuth: (id) =>
      modelRegistry.getProviderAuthStatus(id).source === "stored" &&
      modelRegistry.getAll().some((m) => m.provider === id && modelRegistry.isUsingOAuth(m)),
    token: async (id) => {
      const result = await modelRegistry.getProviderAuth(id);
      if (result?.source !== "OAuth") return;
      const bearer = result.auth.headers?.Authorization;
      const token = typeof bearer === "string" ? /^Bearer (.+)$/.exec(bearer)?.[1] : undefined;
      return result.auth.apiKey ?? token;
    },
  });

  const env = process.env;
  const readOnly = env.YAAT_READ_ONLY === "1";
  const readOnlyTools = new Set<string>(READ_ONLY_PI_TOOLS);
  const readOnlyPanelTools = new Set<string>();
  let searchEnabled = false;
  let foldEnabled = false;
  if (readOnly) {
    pi.on("tool_call", (event) => {
      if (
        !readOnlyTools.has(event.toolName) &&
        !readOnlyPanelTools.has(event.toolName) &&
        !(searchEnabled && event.toolName === "tool_search") &&
        !(foldEnabled && event.toolName === PANEL_GATEWAY_TOOL_NAME)
      ) {
        return {
          block: true,
          reason: "Read-only aside session: only read, grep, find, ls tools are allowed.",
        };
      }
    });
  }
  const token = env.YAAT_PANEL_TOKEN;
  const port = Number(env.YAAT_PANEL_PORT);
  let peer: PanelSocket | undefined;
  const life = new AbortController();
  const signal = life.signal;
  let started = false;

  signal.addEventListener("abort", () => peer?.close(), { once: true });
  const note = (op: Wire.PanelEvent) => {
    if (peer && !peer.signal.aborted) peer.send(op);
  };

  pi.registerCommand("quota", {
    description: "Show account quota across configured providers",
    handler: async (_args, ctx) => {
      const samples = await Promise.all(
        registry.ids.map((id) => registry.read(id, quota(ctx), ctx.signal)),
      );
      if (started) for (const snapshot of samples) void note({ kind: "quota", snapshot });
      const lines = samples.flatMap((s) => [
        s.reason ? `${s.provider}: ${s.reason}` : s.provider,
        ...s.groups.flatMap((g) =>
          g.windows.map((w) => `${w.label}: ${w.usedPct}%${resetLabel(w)}`),
        ),
      ]);
      ctx.ui.notify(lines.join("\n"));
    },
  });

  // Do not open a panel connection if a detached child loads this via ambient settings.
  if (!port || !token || env.PI_SUBAGENT_CHILD) return;

  // Only a command context exposes reload. Keep the instance ID across socket
  // reconnects, but not across Pi's replacement of the extension runner.
  const instanceId = randomUUID();
  pi.registerCommand("yaat-reload", {
    handler: async (args, ctx) => {
      if (args === instanceId && ctx.isIdle()) await ctx.reload();
    },
  });

  const unregister = registerContinuity(pi, async ({ keys, task, signal: cancel }) => {
    if (!peer || !connected) throw new Error("Panel connection unavailable");
    return (await peer.request(
      // A colliding tool name can prevent the panel reader from being
      // registered. In that case no replacement would be recoverable.
      { kind: "continuity", keys: names().includes("read_entry") ? keys : [], task },
      AbortSignal.any([cancel, signal, AbortSignal.timeout(2500)]),
    )) as PiContinuity;
  });
  signal.addEventListener("abort", unregister, { once: true });

  const rawDelegation = env.YAAT_PI_SUBAGENTS_DELEGATION;
  const subagentDelegation: PiSubagentsDelegation | undefined =
    rawDelegation === "proactive" || rawDelegation === "manual" ? rawDelegation : undefined;
  const workflowScriptsDisabled = env.YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED === "1";

  let toolset: Wire.PanelToolsetFrame | undefined;
  let connected = false;
  // The async snapshot cannot recover foreground completions. Keep only
  // unacknowledged notifications, scoped to this extension instance.
  type Completion = NonNullable<ReturnType<typeof foregroundCompletion>>;
  const pendingForeground = new Set<Completion>();
  const deliverForeground = (socket: PanelSocket, foreground: Completion) => {
    void socket.request({ kind: "jobs_changed", foreground }).then(
      () => pendingForeground.delete(foreground),
      () => {
        /* A replacement socket retries after toolset negotiation. */
      },
    );
  };
  const owned = new Map<string, { signature: string; definition: Tool }>();
  const names = () => toolset?.tools.map((t) => t.name).filter((name) => owned.has(name)) ?? [];
  // A role or model can select a tool eagerly. Only search activations survive a demotion.
  const eagerOnly = new Set<string>();
  const canSearch = (model: ExtensionContext["model"]) =>
    supportsToolActivation(model) &&
    pi.getAllTools().some((t) => t.name === "tool_search" && t.reachesTools);
  const toolModeFor = (model: ExtensionContext["model"]): ToolMode => {
    if (model?.provider === bundledProvider.id) return "acp_bridge";
    return canSearch(model) ? "deferred_search" : "folded_gateway";
  };

  let toolMode: ToolMode = "folded_gateway";
  let gatewayRegistered = false;
  let gatewayActive = false;
  let gatewaySignature = "";
  let gatewayDefinition: Tool | undefined;

  function collectFoldedTools(activeNames: ReadonlySet<string>): Map<string, FoldedToolEntry> {
    const folded = new Map<string, FoldedToolEntry>();
    for (const tool of toolset?.tools ?? []) {
      if (!owned.has(tool.name) || tool.tier !== "deferred") continue;
      if (readOnly && tool.access !== "read") continue;
      folded.set(tool.name, {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.schema,
        source: "panel",
        access: tool.access,
      });
    }
    if (!readOnly) {
      for (const info of pi.getAllTools()) {
        if (
          !activeNames.has(info.name) ||
          !FOLDABLE_SUBAGENT_TOOLS.has(info.name) ||
          owned.has(info.name) ||
          info.exposure === "hidden" ||
          info.exposure === "model-only"
        ) {
          continue;
        }
        folded.set(info.name, {
          name: info.name,
          description: info.description ?? "",
          inputSchema: object(info.parameters),
          source: "nested",
          access: "write",
        });
      }
    }
    return folded;
  }

  function collectFoldedToolsFromLoadout(
    declared: readonly { name: string; description?: string; parameters?: unknown }[],
  ): Map<string, FoldedToolEntry> {
    const folded = new Map<string, FoldedToolEntry>();
    for (const tool of toolset?.tools ?? []) {
      if (!owned.has(tool.name) || tool.tier !== "deferred") continue;
      if (readOnly && tool.access !== "read") continue;
      folded.set(tool.name, {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.schema,
        source: "panel",
        access: tool.access,
      });
    }
    if (!readOnly) {
      for (const info of declared) {
        if (!FOLDABLE_SUBAGENT_TOOLS.has(info.name) || owned.has(info.name)) continue;
        folded.set(info.name, {
          name: info.name,
          description: info.description ?? "",
          inputSchema: object(info.parameters),
          source: "nested",
          access: "write",
        });
      }
    }
    return folded;
  }

  function hideGateway() {
    if (gatewayRegistered && gatewayDefinition && gatewayDefinition.exposure !== "hidden") {
      gatewayDefinition = { ...gatewayDefinition, exposure: "hidden" };
      pi.registerTool(gatewayDefinition);
    }
    gatewayActive = false;
  }

  function syncGateway(mode: ToolMode, activeNames: ReadonlySet<string>): boolean {
    if (!connected || mode !== "folded_gateway") {
      hideGateway();
      return false;
    }
    if (!gatewayRegistered && pi.getAllTools().some((t) => t.name === PANEL_GATEWAY_TOOL_NAME)) {
      gatewayActive = false;
      return false;
    }
    const folded = collectFoldedTools(activeNames);
    if (folded.size === 0) {
      hideGateway();
      return false;
    }
    const description = buildPanelGatewayDescription([...folded.values()]);
    const signature = JSON.stringify({ readOnly, description });
    if (
      !gatewayRegistered ||
      gatewaySignature !== signature ||
      gatewayDefinition?.exposure === "hidden"
    ) {
      const definition: Tool = {
        name: PANEL_GATEWAY_TOOL_NAME,
        label: PANEL_GATEWAY_TOOL_NAME,
        description,
        parameters: PANEL_GATEWAY_PARAMETERS,
        exposure: "direct",
        ...(readOnly ? { annotations: { readOnlyHint: true } } : {}),
        prepareArguments(args) {
          const [error] = Errors(PANEL_GATEWAY_PARAMETERS, args);
          if (error)
            throw new Error(`${PANEL_GATEWAY_TOOL_NAME}${error.instancePath} ${error.message}`);
          return args;
        },
        prepareLoadout(loadout) {
          if (!connected || toolMode !== "folded_gateway") return undefined;
          const liveFolded = collectFoldedToolsFromLoadout(loadout.declared);
          if (liveFolded.size === 0) return undefined;
          const hiddenDeclarations = [...liveFolded.values()]
            .filter((entry) => entry.source === "nested")
            .map((entry) => entry.name);
          return {
            ...(hiddenDeclarations.length ? { hiddenDeclarations } : {}),
            descriptions: {
              [PANEL_GATEWAY_TOOL_NAME]: buildPanelGatewayDescription([...liveFolded.values()]),
            },
          };
        },
        directCallError(toolName, loadout) {
          if (!connected || toolMode !== "folded_gateway") return undefined;
          const liveFolded = collectFoldedToolsFromLoadout(loadout.declared);
          if (!liveFolded.has(toolName)) return undefined;
          return `Tool "${toolName}" is folded under ${PANEL_GATEWAY_TOOL_NAME}. Call ${PANEL_GATEWAY_TOOL_NAME} with {"action":"call","tool":${JSON.stringify(toolName)},"arguments":{...}} or {"action":"describe","tool":${JSON.stringify(toolName)}}.`;
        },
        async execute(callId, params: unknown, cancel = signal, onUpdate, execCtx) {
          if (!connected || toolMode !== "folded_gateway") {
            throw new Error("Panel tool gateway is not active");
          }
          const liveFolded = collectFoldedTools(new Set(pi.getActiveTools()));
          const resolved = resolveFoldedToolCall(params, liveFolded, { readOnly });
          if (resolved.kind === "error") throw new Error(resolved.message);
          if (resolved.kind === "reply") {
            return { content: [{ type: "text", text: resolved.text }], details: {} };
          }
          const { target, arguments: targetArgs } = resolved;
          if (target.source === "panel") {
            const [error] = Errors(target.inputSchema as Tool["parameters"], targetArgs);
            if (error) throw new Error(`${target.name}${error.instancePath} ${error.message}`);
            if (!connected || !peer) throw new Error("Panel connection unavailable");
            const { text, isError } = (await peer.request(
              { kind: "call" as const, name: target.name, params: targetArgs, callId },
              cancel,
            )) as { text: string; isError: boolean };
            if (isError) throw new Error(text);
            return { content: [{ type: "text", text }], details: {} };
          }
          if (readOnly) {
            throw new Error("Read-only aside session cannot invoke subagent tools");
          }
          if (typeof execCtx?.executeTool !== "function") {
            throw new Error(
              `Cannot invoke folded tool "${target.name}": nested tool execution is unavailable`,
            );
          }
          const outcome = await execCtx.executeTool(target.name, targetArgs, {
            signal: cancel,
            onUpdate,
          });
          if (outcome.isError) {
            const errorText = outcome.result.content
              .filter((part): part is { type: "text"; text: string } => part.type === "text")
              .map((part) => part.text)
              .join("\n");
            throw new Error(errorText || `${target.name} failed`);
          }
          return {
            content: outcome.result.content,
            details: outcome.result.details ?? {},
          };
        },
      };
      pi.registerTool(definition);
      gatewayDefinition = definition;
      gatewayRegistered = true;
      gatewaySignature = signature;
    }
    gatewayActive = true;
    return true;
  }

  function select(active: string[], mode: ToolMode, gatewayNeeded: boolean) {
    const selected = new Set(
      active.filter((name) =>
        gatewayRegistered && name === PANEL_GATEWAY_TOOL_NAME
          ? false
          : readOnly
            ? readOnlyTools.has(name)
            : !owned.has(name),
      ),
    );
    if (!connected) return [...selected];
    for (const tool of toolset?.tools ?? []) {
      if (!owned.has(tool.name)) continue;
      if (tool.tier === "deferred") {
        if (mode === "folded_gateway" && gatewayNeeded) continue;
        const activated = active.includes(tool.name) && !eagerOnly.has(tool.name);
        if (mode === "deferred_search") {
          selected.add("tool_search");
          eagerOnly.delete(tool.name);
          if (!activated) continue;
        } else if (!activated) {
          eagerOnly.add(tool.name);
        }
      }
      selected.add(tool.name);
    }
    if (mode === "folded_gateway" && gatewayNeeded) selected.add(PANEL_GATEWAY_TOOL_NAME);
    return [...selected];
  }

  // Withdraw only the search activation that YAAT supplied. Pi and other extensions
  // may already have selected the same loader for their own tools.
  let addedSearch = false;
  function syncSelection(active: string[], mode: ToolMode) {
    const base = addedSearch ? active.filter((name) => name !== "tool_search") : active;
    const gatewayNeeded = syncGateway(mode, new Set(base));
    const next = select(base, mode, gatewayNeeded);
    addedSearch = !base.includes("tool_search") && next.includes("tool_search");
    foldEnabled = connected && mode === "folded_gateway" && gatewayNeeded;
    pi.setActiveTools(next);
    return next;
  }

  function hide(name: string) {
    const entry = owned.get(name);
    if (!entry || entry.definition.exposure === "hidden") return;
    entry.definition = { ...entry.definition, exposure: "hidden" };
    pi.registerTool(entry.definition);
  }

  // Forked child sessions copy persisted tool results. Keep search hits on
  // the owner only, until the assistant consumes the result.
  const searchResults = new Map<string, string>();
  const memoryTools = new Set(["memory_search", "memory_save", "memory_forget"]);
  let offered: Wire.PanelToolsetFrame | undefined;
  let memoryEnabled = false;
  function apply(
    next: Wire.PanelToolsetFrame,
    restore: string[],
    model: ExtensionContext["model"],
  ) {
    const enable =
      !!model &&
      (providerCapabilities(model.provider, model.api).stateful ||
        statelessPiReplay(model.provider, model.api));
    if (
      signal.aborted ||
      (offered && next.version <= offered.version && connected && enable === memoryEnabled)
    )
      return;
    if (offered && next.version <= offered.version) next = offered;
    offered = next;
    memoryEnabled = enable;
    if (!enable)
      next = { ...next, memory: false, tools: next.tools.filter((t) => !memoryTools.has(t.name)) };
    if (readOnly) {
      next = {
        ...next,
        tools: next.tools.filter((tool) => tool.access === "read" && tool.name !== "ask_questions"),
      };
    }
    const previousActive = new Set([...pi.getActiveTools(), ...restore]);
    const existing = new Set(pi.getAllTools().map(({ name }) => name));
    for (const name of owned.keys()) {
      if (!next.tools.some((tool) => tool.name === name)) {
        hide(name);
        eagerOnly.delete(name);
      }
    }
    for (const { name, description, schema, tier, access } of next.tools) {
      const signature = JSON.stringify({ description, schema, tier, access });
      const entry = owned.get(name);
      if (
        (entry?.signature === signature && entry.definition.exposure !== "hidden") ||
        (!entry && existing.has(name))
      )
        continue;
      const previousTier = toolset?.tools.find((tool) => tool.name === name)?.tier;
      if (
        tier === "core" &&
        previousTier !== "core" &&
        !(previousTier === "deferred" && previousActive.has(name))
      )
        eagerOnly.add(name);
      const execute: Tool["execute"] = async (callId, params: unknown, cancel = signal) => {
        const op = { kind: "call" as const, name, params, callId };
        if (!connected || !peer) throw new Error("Panel connection unavailable");
        const { text, isError } = (await peer.request(op, cancel)) as {
          text: string;
          isError: boolean;
        };
        if (isError) throw new Error(text);
        if (name === "memory_search") {
          searchResults.set(callId, text);
          return {
            content: [
              {
                type: "text",
                text: "Search completed. Results are visible only to the requesting turn.",
              },
            ],
            details: {},
          };
        }
        return { content: [{ type: "text", text }], details: {} };
      };
      const parameters = schema as Tool["parameters"];
      const definition: Tool = {
        name,
        label: name,
        description,
        parameters,
        // Pi coercion can turn "", false or 0 into a null placeholder before
        // dispatch. Check the original call against the same schema as ACP.
        prepareArguments(args) {
          const [error] = Errors(parameters, args);
          if (error) throw new Error(`${name}${error.instancePath} ${error.message}`);
          return args;
        },
        execute,
        annotations: { readOnlyHint: access === "read" },
        exposure:
          name === "ask_questions" ? "model-only" : tier === "deferred" ? "deferred" : "direct",
      };
      pi.registerTool(definition);
      owned.set(name, { signature, definition });
    }
    toolset = next;
    if (readOnly) {
      readOnlyPanelTools.clear();
      for (const tool of next.tools) {
        if (owned.has(tool.name)) readOnlyPanelTools.add(tool.name);
      }
    }
  }

  async function subagents<T = unknown>(method: string, params?: unknown, ms = 3000) {
    const requestId = randomUUID();
    type Reply = { success: boolean; data: T; error?: { message?: string } };
    let off = () => {};
    const promise = new Promise<Reply>((resolve) => {
      off = pi.events.on(`${bus}:reply:${requestId}`, (value) => resolve(value as Reply));
    });
    try {
      pi.events.emit(`${bus}:request`, { version: 1, requestId, method, params });
      const reply = await Promise.race([promise, delay(ms, null, { signal })]);
      if (!reply?.success) throw new Error(reply?.error?.message ?? `Subagents ${method} failed`);
      return reply.data;
    } finally {
      off();
    }
  }

  async function answer(
    socket: PanelSocket,
    f: Wire.PanelRequest & { id: string },
    ctx: ExtensionContext,
  ) {
    const reply = { kind: "reply" as const, id: f.id };
    try {
      let result: unknown;
      if (f.kind === "subagents") result = await subagents(f.method, f.params);
      else if (f.pending)
        result = await acpReplayNeedsCompaction(
          pi,
          ctx,
          f.target,
          f.pending,
          socket.signal,
          f.timeoutMs,
        );
      else {
        const { messages } = ctx.sessionManager.buildSessionProjection();
        const live = await readContinuity(
          pi,
          messages,
          messages.some((m) => m.role === "compactionSummary"),
          socket.signal,
        );
        result = replayNeedsCompaction(
          ctx.model,
          ctx.sessionManager,
          ctx.modelRegistry,
          f.target,
          live,
          ctx.getSystemPrompt(),
        );
      }
      if (!socket.signal.aborted) socket.send({ ...reply, result });
    } catch (error) {
      if (!socket.signal.aborted) socket.send({ ...reply, error: String(error).slice(0, 1024) });
    }
  }

  async function start(ctx: ExtensionContext) {
    const m = ctx.sessionManager;
    // In-process child sessions can share the owner's environment. Do not
    // attach an inherited panel even when a fresh session has no parent header.
    if (
      started ||
      m.getHeader()?.parentSession ||
      (env.YAAT_PANEL_OWNER && m.getSessionId() !== env.YAAT_PANEL_OWNER)
    )
      return;
    started = true;
    const owner = m.getSessionId();
    const offMemory = registerAcpMemory(pi, owner, () => {
      if (!connected || !toolset?.memory || m.getSessionId() !== owner) return;
      return {
        // The ACP renderer checks the exact UTF-8 budget after all mandatory sections.
        plan: (epoch, cancel) =>
          memoryRequest(
            {
              kind: "plan",
              epoch,
              compacted: false,
              availableTokens: Number.MAX_SAFE_INTEGER,
            },
            cancel,
          ),
        delivered: async (receipt) => {
          await memoryRequest({ kind: "delivered", ...receipt });
        },
        searchResult: (id) => searchResults.get(id),
      };
    });
    signal.addEventListener("abort", offMemory, { once: true });

    if (
      !readOnly &&
      pi.getActiveTools().includes("bash") &&
      pi
        .getAllTools()
        .some((tool) => tool.name === "bash" && tool.sourceInfo?.path === "builtin:bash")
    ) {
      // Keep Pi's implementation,
      // including shell settings, and cap valid calls below the stdio deadline.
      // Use Pi's effective settings accessors: getShellPath expands ~ and file URLs.
      const settings = SettingsManager.inMemory(pi.getSettings?.());
      const bash = createBashToolDefinition(ctx.cwd, {
        shellPath: settings.getShellPath(),
        commandPrefix: settings.getShellCommandPrefix(),
      });
      pi.registerTool({
        ...bash,
        execute(id, args, signal, update, current) {
          const requested = args.timeout;
          const cap = providerCapabilities(current.model?.provider).toolTimeoutSeconds;
          // Leave invalid timeouts to Pi, including values beyond Node's timer range.
          const capped =
            cap !== undefined &&
            requested !== undefined &&
            requested > cap &&
            requested <= 2_147_483_647 / 1000;
          return bash.execute(
            id,
            capped ? { ...args, timeout: cap } : args,
            signal,
            update,
            current,
          );
        },
      });
    }

    const root = env.YAAT_PI_SUBAGENTS_ROOT;
    const required = root
      ? await registerChildExtensions(root, m.getSessionId(), env.YAAT_PI_ANTIGRAVITY_ENTRY)
      : undefined;
    if (signal.aborted) return required?.dispose();
    signal.addEventListener("abort", () => required?.dispose(), { once: true });

    let subagentsSessionId: string | null = null;
    type Ping = { session: { sessionId: string } };
    for (let i = 0; root && i < 12 && !subagentsSessionId && !signal.aborted; i++) {
      const ping = await subagents<Ping>("ping", undefined, 250).catch(() => null);
      subagentsSessionId = ping?.session.sessionId ?? null;
    }

    const report: Wire.PanelReadyReport = {
      instanceId,
      subagentsSessionId,
      ownerToolNames: [],
      requiredExtensionsRegistered: !!required,
    };

    let restore: string[] = [];
    while (!signal.aborted) {
      try {
        const socket = (peer = PanelSocket.connect(port, token!));
        socket.read<ToPi>((frame) => {
          if (frame.kind === "auth_error") return life.abort();
          if (!connected && frame.kind !== "toolset") return socket.close();
          if (frame.kind === "toolset") {
            const first = !connected;
            apply(frame, restore, ctx.model);
            connected = true;
            toolMode = toolModeFor(ctx.model);
            searchEnabled = toolMode === "deferred_search";
            syncSelection([...pi.getActiveTools(), ...restore], toolMode);
            restore = [];
            report.ownerToolNames = names();
            socket.send({ kind: "ready", report });
            if (first) for (const result of pendingForeground) deliverForeground(socket, result);
          } else if (frame.kind === "call_reply") socket.resolve(frame);
          else if (frame.kind === "subagents" || frame.kind === "replay_check")
            void answer(socket, frame, ctx);
        });
        await once(socket.socket, "close");
      } catch {
        /* Reconnect and receive a fresh snapshot. */
      }
      peer?.close();
      peer = undefined;
      if (connected)
        restore = pi.getActiveTools().filter((name) => owned.has(name) && !eagerOnly.has(name));
      connected = false;
      searchEnabled = false;
      foldEnabled = false;
      if (readOnly) readOnlyPanelTools.clear();
      hideGateway();
      for (const name of owned.keys()) hide(name);
      syncSelection(pi.getActiveTools(), toolMode);
      await delay(250, undefined, { signal }).catch(() => undefined);
    }
  }

  let fingerprint: string | undefined;
  let retry: { fingerprint: string; at: number } | undefined;

  // Pi serializes session_start handlers; the bus responder may be registered after us.
  pi.on("session_start", (_e, ctx) => {
    fingerprint = registryFingerprint(env.PI_CODING_AGENT_DIR);
    void start(ctx).catch(() => life.abort());
  });

  for (const event of [
    "subagent:async-started",
    "subagent:jobs-changed",
    "subagent:child-status",
    "subagent:async-complete",
    "subagent:foreground-complete",
    "subagent:process-terminal",
  ]) {
    const off = pi.events.on(event, (value) => {
      const completion = event === "subagent:async-complete" ? childCompletion(value) : undefined;
      const started = event === "subagent:async-started" ? childStarted(value) : undefined;
      const foreground =
        event === "subagent:foreground-complete" ? foregroundCompletion(value) : undefined;
      if (foreground) {
        pendingForeground.add(foreground);
        if (peer && connected) deliverForeground(peer, foreground);
      } else note({ kind: "jobs_changed", completion, started });
    });
    signal.addEventListener("abort", off, { once: true });
  }

  pi.on("session_shutdown", () => life.abort());

  let paired: ReturnType<typeof recovery.decodePiPairedPrompt>;
  pi.on("input", ({ source, text }) => {
    paired = started && source === "rpc" ? recovery.decodePiPairedPrompt(text, token) : undefined;
    if (paired) return { action: "transform", text: paired.userText };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!started) return;
    // Claim the pair before yielding; queued input can arrive during the refresh.
    const pair =
      event.messageType === "user" && event.prompt === paired?.userText ? paired : undefined;
    if (pair) paired = undefined;

    const current = registryFingerprint(env.PI_CODING_AGENT_DIR);
    if (
      current !== undefined &&
      current !== fingerprint &&
      !(retry?.fingerprint === current && Date.now() < retry.at) &&
      typeof ctx.modelRegistry?.refresh === "function"
    ) {
      try {
        await ctx.modelRegistry.refresh({ allowNetwork: false });
        // Pi reports invalid models.json separately and uses its fallback catalog.
        // A corrected file gets a new fingerprint; don't reprocess the same invalid file.
        fingerprint = current;
        retry = undefined;
      } catch {
        retry = { fingerprint: current, at: Date.now() + 1000 };
      }
    }

    const options = event.systemPromptOptions;
    const nextMode = toolModeFor(ctx.model);
    const previousMemory = memoryEnabled;
    if (connected && offered) apply(offered, [], ctx.model);
    const modeChanged = connected && (nextMode !== toolMode || previousMemory !== memoryEnabled);
    const gatewayBefore = gatewayActive;
    if (connected) {
      toolMode = nextMode;
      searchEnabled = nextMode === "deferred_search";
    }
    const gatewayNeeded = connected ? syncGateway(nextMode, new Set(options.selectedTools)) : false;
    foldEnabled = connected && nextMode === "folded_gateway" && gatewayNeeded;
    if (connected && (modeChanged || gatewayNeeded !== gatewayBefore)) {
      // Pi starts each turn from its base loadout. Persist a model switch or gateway activation there as well.
      const active = syncSelection(pi.getActiveTools(), nextMode);
      options.selectedTools = [
        ...options.selectedTools.filter(
          (name) =>
            !owned.has(name) &&
            !(gatewayRegistered && name === PANEL_GATEWAY_TOOL_NAME) &&
            (name !== "tool_search" || active.includes(name)),
        ),
        ...active.filter(
          (name) => owned.has(name) || (gatewayRegistered && name === PANEL_GATEWAY_TOOL_NAME),
        ),
      ];
    }
    options.selectedTools = select(options.selectedTools, nextMode, gatewayNeeded);
    if (Array.isArray(options.skills)) {
      // Classify from the full last-known panel toolset so transient disconnects and colliding
      // third-party tool names never reopen personal host skills in project sessions.
      const role = detectPanelRole(toolset?.tools.map((t) => t.name) ?? [], readOnly);
      options.skills = filterRoleSkills(options.skills, {
        role,
        agentDir: env.PI_CODING_AGENT_DIR,
        hostPiAgentDir: hostPaths(env).piAgent,
        piSubagentsRoot: env.YAAT_PI_SUBAGENTS_ROOT,
      });
    }
    options.sections.agent_team_panel = connected ? (toolset?.instructions ?? "") : "";
    const instructions = providerCapabilities(ctx.model?.provider).instructions;
    if (instructions) options.sections.provider_panel = instructions;
    else delete options.sections.provider_panel;
    const delegationPolicy =
      !readOnly && subagentDelegation && options.selectedTools.includes("subagent")
        ? buildSubagentDelegationPolicy(subagentDelegation, workflowScriptsDisabled)
        : "";
    if (delegationPolicy) options.sections.subagent_delegation = delegationPolicy;
    else delete options.sections.subagent_delegation;

    if (!pair) return;
    const { panelContext: content, reportId } = pair;
    const customType = recovery.PI_PANEL_CONTEXT_TYPE;
    // Pi appends this after the original user message; ACP sees it as the current request.
    const details = { reportId };
    return { message: { customType, content, display: true, details } };
  });

  // Carry 429/SSE reset hints across transport hooks until `message_end` sees the assistant error.
  let reset: number | undefined, detail: string | undefined;
  let http429 = false;
  let ultraReset: { model: string; at: number } | undefined;
  pi.on("turn_start", () => {
    http429 = false;
    reset = detail = ultraReset = undefined;
  });

  pi.on("after_provider_response", ({ status, headers }, ctx) => {
    detail = undefined;
    http429 = status === 429;
    reset = http429 ? headerReset(headers) : undefined;
    ultraReset = undefined;
    if (status === 429 && ctx.model?.provider === GOOGLE_AI_ULTRA) {
      const seconds = Number(headers["retry-after"]);
      const at = seconds >= 300 ? futureReset(Date.now() / 1000 + seconds) : undefined;
      if (at) ultraReset = { model: ctx.model.id, at };
    }
  });

  pi.on("provider_stream_event", ({ data }) => {
    const f = object(data);
    const failed = f.type === "response.failed" ? object(f.response).error : undefined;
    const error = object(failed ?? (f.type === "error" ? (f.error ?? f) : undefined));
    const code = String(error.code ?? error.type);
    if (
      ["usage_limit_reached", "rate_limit_exceeded", "rate_limit_error", "model_cooldown"].includes(
        code,
      )
    ) {
      detail = typeof error.message === "string" ? error.message : code;
      reset = futureReset(error.resets_at) ?? reset;
    } else reset = detail = undefined;
  });

  type Metrics = Extract<MemoryRequest, { kind: "metrics" }>;
  let pending: Metrics | undefined;
  let previous: Buffer | undefined;
  const memoryRequest = async (request: MemoryRequest, cancel?: AbortSignal) => {
    if (!connected || !peer) return;
    const timeout = AbortSignal.timeout(2500);
    return peer
      .request({ kind: "memory", request }, cancel ? AbortSignal.any([cancel, timeout]) : timeout)
      .catch(() => undefined) as Promise<MemoryPlan | undefined>;
  };
  // Compare only consecutive provider payloads. Session JSONL and diagnostics
  // receive neither the payload nor the bytes kept for the next comparison.
  pi.on("before_provider_request", ({ payload }) => {
    if (!pending) {
      previous = undefined;
      return;
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(JSON.stringify(payload));
    } catch {
      previous = undefined;
      pending.requestBytes = pending.stablePrefixBytes = null;
      return;
    }
    pending.requestBytes = bytes.length;
    pending.stablePrefixBytes = null;
    if (previous) {
      let i = 0;
      while (i < bytes.length && i < previous.length && bytes[i] === previous[i]) i++;
      pending.stablePrefixBytes = i;
    }
    previous = bytes;
  });
  pi.on("message_end", ({ message }) => {
    if (!started) return;
    if (message.role === "assistant") {
      if (message.stopReason !== "error") searchResults.clear();
      if (pending) {
        if (pending.requestBytes === null) previous = undefined;
        if (
          message.usage?.totalTokens > 0 ||
          message.usage?.input > 0 ||
          message.usage?.cacheRead > 0
        ) {
          pending.cacheRead = message.usage.cacheRead ?? null;
          pending.uncachedInput = message.usage.input ?? null;
        }
        void memoryRequest(pending);
        pending = undefined;
      }
      const error = message.errorMessage ?? "";
      const limited = (detail && error.includes(detail)) || isRateLimitError(error);
      const cooldown = limited || (http429 && !notRecoverable(error));
      http429 = false;
      const retry =
        message.provider === GOOGLE_AI_ULTRA
          ? message.api === "google-interactions" &&
            ultraReset?.model === message.model &&
            piUltraLimit(error, message.model)?.kind === "allowance" &&
            futureReset(ultraReset.at)
          : limited && !notRecoverable(error) && futureReset(reset);
      reset = detail = ultraReset = undefined;
      if (
        message.stopReason === "error" &&
        providerCapabilities(message.provider, message.api).nativeLimitReset
      ) {
        if (retry) return { message: { ...message, yaatLimitReset: retry } };
        if (cooldown && message.provider !== GOOGLE_AI_ULTRA)
          return { message: { ...message, yaatRateLimited: true } };
      }
    }
    const authenticated = recovery.authenticatePiRecoveryMessage(message, token);
    if (authenticated) return { message: authenticated as typeof message };
  });

  pi.on("context", ({ messages }, ctx) => {
    pending = undefined;
    const recovered = recovery.projectPiRecoveryContext(messages) as typeof messages | undefined;
    if (
      !started ||
      !connected ||
      !ctx.model ||
      !statelessPiReplay(ctx.model.provider, ctx.model.api)
    ) {
      previous = undefined;
      return recovered && { messages: recovered };
    }
    const current = recovered ?? messages;
    const model = ctx.model;
    return readContinuity(
      pi,
      current,
      current.some((m) => m.role === "compactionSummary"),
      ctx.signal ?? signal,
    ).then(async (live) => {
      const projected = projectStatelessContext(
        current,
        live,
        () => ctx.sessionManager.buildSessionProjection(),
        (type, data) => pi.appendEntry(type, data),
      );
      if (!toolset?.memory) {
        previous = undefined;
        return { messages: projected };
      }
      const ownerMessages = searchResults.size
        ? projected.map((m) => {
            if (m.role !== "toolResult" || m.toolName !== "memory_search") return m;
            const text = searchResults.get(m.toolCallId);
            return text ? { ...m, content: [{ type: "text" as const, text }] } : m;
          })
        : projected;
      const result = await projectPiMemory(ownerMessages, model, ctx.getSystemPrompt(), (request) =>
        memoryRequest(request, ctx.signal),
      );
      if (result.traceId)
        pending = {
          kind: "metrics",
          traceId: result.traceId,
          injected: result.injected,
          stablePrefixBytes: null,
          requestBytes: null,
          cacheRead: null,
          uncachedInput: null,
        };
      else previous = undefined;
      return { messages: result.messages };
    });
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!started || !ctx.model || ctx.signal?.aborted || event.outcome !== "completed") return;
    const id = event.message.role === "assistant" ? event.message.provider : ctx.model.provider;
    if (
      event.context.pendingMessages.length ||
      !allowsBoundarySteer(id, env.YAAT_PI_ACP_BOUNDARY_STEER === "1")
    )
      return;
    // Pi must stay at the turn boundary until the host finishes claiming the input.
    await peer?.request({ kind: "steer", until: Date.now() + 2000 }).catch(() => undefined);
  });
}
