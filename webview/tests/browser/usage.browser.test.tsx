import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { QuotaState } from "../../../shared/quota";
import type {
  SessionContextItemBody,
  SessionContextResponse,
} from "../../../shared/session-context";
import { QuotaPanel } from "../../src/sidebar/QuotaPanel";
import { clearSessionContextCache } from "../../src/panels/session-context/useContextSnapshots";
import { clearUsageOverviewCache } from "../../src/usage/UsageDashboard";
import { initFrame } from "../fakeSocket";
import { cleanupSocketApp, mountSocketApp } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { deferred } from "../helpers/deferred";
import { agent, workspace } from "../helpers/fixtures";
import { overview, overviewResponse, recordsUntil, usageUrl } from "../usageFixtures";
import "../../src/styles.css";

const session = workspace("local:usage", {
  name: "Usage workspace",
  agents: ["Lead", "Allen", "Shorekeeper", "Perseus", "Ayanami"].map((name, index) =>
    agent(`agent-${index + 1}`, { name, isDefault: index === 0 }),
  ),
});
const notFound = () => new Response(null, { status: 404 });

function boot(request: typeof fetch = () => Promise.resolve(notFound()), quota?: QuotaState) {
  vi.stubGlobal("fetch", request);
  return mountSocketApp(
    undefined,
    initFrame([session, workspace("ws-123456789", { name: "Design workspace" })], { quota }),
  ).view.container;
}

afterEach(() => {
  clearSessionContextCache();
  clearUsageOverviewCache();
  cleanupSocketApp();
});

it("Usage opens as a sheet with range and vendor switching, spotlight, session jump, and Escape focus restore", async () => {
  await themedViewport(1280, 800, "light");
  const day = 86_400_000;
  const spans: Record<string, number> = {
    "24h": day,
    "7d": 7 * day,
    "30d": 30 * day,
    "90d": 90 * day,
  };
  const trend = [
    {
      ...overview.trend[0],
      models: [
        { model: "example-model", tokens: 3 },
        { model: null, tokens: 3 },
      ],
    },
    {
      ...overview.trend[1],
      models: [
        { model: "example-model", tokens: 100 },
        { model: null, tokens: 4 },
      ],
    },
  ];
  const end = recordsUntil + 13 * 3_600_000;
  const windowed = (range: string) =>
    overviewResponse({
      since: end - (spans[range] ?? spans["30d"]),
      until: end,
      trend,
    });
  boot((url) => {
    const { pathname, searchParams } = usageUrl(url);
    return Promise.resolve(
      pathname === "/api/usage/overview"
        ? windowed(searchParams.get("range") ?? "30d")
        : notFound(),
    );
  });

  const opener = page.getByRole("button", { name: "Usage", exact: true });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Usage" });
  await expect.element(dialog.getByRole("img", { name: "Token types by UTC day" })).toBeVisible();
  await expect.element(dialog.getByText("92.31%", { exact: true })).toBeVisible();

  const range = dialog.getByRole("group", { name: "Range" });
  await expect
    .element(range.getByRole("button", { name: "30d" }))
    .toHaveAttribute("aria-pressed", "true");
  const channelGroup = dialog.getByRole("group", { name: "Vendor" });
  await channelGroup.getByRole("button", { name: "OpenAI" }).click();
  await expect.element(dialog.getByText("UTC day · OpenAI")).toBeVisible();

  await range.getByRole("button", { name: "7d" }).click();
  await expect.element(dialog.getByRole("img", { name: "Token types by UTC hour" })).toBeVisible();
  await expect.element(dialog.getByText("UTC 4h · hourly · OpenAI")).toBeVisible();

  await range.getByRole("button", { name: "24h" }).click();
  await expect.element(dialog.getByText("UTC hour · OpenAI")).toBeVisible();

  await range.getByRole("button", { name: "90d" }).click();
  await expect
    .element(range.getByRole("button", { name: "90d" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(dialog.getByText("UTC day · OpenAI")).toBeVisible();

  await range.getByRole("button", { name: "30d" }).click();
  await expect.element(dialog.getByRole("img", { name: "Token types by UTC day" })).toBeVisible();

  await dialog.getByRole("button", { name: /^example-model/ }).click();
  await expect
    .element(dialog.getByRole("img", { name: "Top model families by UTC day" }))
    .toBeVisible();

  await expect.element(dialog.getByRole("button", { name: /Deleted workspace/ })).toBeDisabled();
  await dialog.getByRole("button", { name: /^Design workspace/ }).click();
  await expect.element(dialog).not.toBeInTheDocument();

  await opener.click();
  await expect.element(dialog.getByRole("img", { name: /by UTC day/ })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(opener).toHaveFocus();
});

it("filters Google, OpenAI, and Kimi channels in the Usage overview", async () => {
  await themedViewport(1280, 800, "light");
  boot((url) => {
    const { searchParams } = usageUrl(url);
    const model = searchParams.get("channel") ?? searchParams.get("channels") ?? "all";
    return Promise.resolve(
      overviewResponse({
        availableChannels: [
          "antigravity-acp",
          "google-ai-ultra",
          "openai",
          "openai-codex",
          "kimi-coding",
        ],
        ranking: [{ ...overview.ranking[0], model }],
      }),
    );
  });

  await page.getByRole("button", { name: "Usage", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Usage" });
  await dialog.getByRole("button", { name: "Google" }).click();
  const group = dialog.getByRole("group", { name: "Google channels" });
  const agy = group.getByRole("button", { name: "Agy" });
  const native = group.getByRole("button", { name: "𝝿-Native" });

  const both = "antigravity-acp,google-ai-ultra";
  const expectFilter = async (agyPressed: boolean, nativePressed: boolean, model: string) => {
    await expect.element(agy).toHaveAttribute("aria-pressed", String(agyPressed));
    await expect.element(native).toHaveAttribute("aria-pressed", String(nativePressed));
    await expect.element(dialog.getByText(model, { exact: true })).toBeVisible();
  };

  await expectFilter(true, true, both);
  await agy.click();
  await expectFilter(false, true, "google-ai-ultra");
  await native.click();
  await expectFilter(true, false, "antigravity-acp");
  await native.click();
  await expectFilter(true, true, both);

  const vendor = dialog.getByRole("group", { name: "Vendor" });
  await vendor.getByRole("button", { name: "OpenAI" }).click();
  await expect.element(dialog.getByText("openai,openai-codex", { exact: true })).toBeVisible();
  await vendor.getByRole("button", { name: "Kimi" }).click();
  await expect.element(dialog.getByText("kimi-coding", { exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("group", { name: /channels$/ })).not.toBeInTheDocument();
});

it("Session context opens docked, maximizes on demand, loads older steps, and previews raw items", async () => {
  await themedViewport(1280, 800, "light");
  const step2: SessionContextResponse["timeline"]["steps"][number] = {
    step: 2,
    turn: 2,
    entryId: "e2",
    timestamp: Date.UTC(2026, 4, 22, 10, 5),
    model: "openai-codex/gpt-6.2-sol",
    promptTokens: 48_000,
    inputTokens: 4_000,
    cacheReadTokens: 44_000,
    cacheWriteTokens: 0,
    outputTokens: 600,
    deltaTokens: 12_000,
    durationMs: 4_200,
    ttftMs: 600,
    decodeMs: 2_400,
    toolMs: 1_200,
    event: null,
    categories: [
      { id: "system", tokens: 12_000 },
      { id: "tool", tokens: 30_000 },
    ],
    unestimatedTokens: 6_000,
    userSummary: "Check bundle size",
    toolName: "read_file",
    toolSummary: "webview/vite.budget.ts",
    replySummary: "Initial JS is under budget.",
  };
  const step1 = {
    ...step2,
    step: 1,
    turn: 1,
    entryId: "e1",
    promptTokens: 36_000,
    deltaTokens: null,
  };
  const basePayload = (withOlder: boolean): SessionContextResponse => ({
    workspaceId: session.id,
    workspaceName: session.name,
    agents: session.agents.map((entry) => ({ ...entry, backend: "pi" })),
    selectedAgentId: "agent-1",
    clearCount: 1,
    selectedEpochId: "current",
    epochs: [
      {
        id: "current",
        current: true,
        backend: "pi",
        model: "openai-codex/gpt-6.2-sol",
        clearedAt: null,
        lastPromptTokens: 48_000,
      },
      {
        id: "retired",
        current: false,
        backend: "pi",
        model: "openai-codex/gpt-6.2-sol",
        clearedAt: step1.timestamp,
        lastPromptTokens: 36_000,
      },
    ],
    retiredSessionsLimit: 15,
    status: "ok",
    sourceKind: "pi",
    partial: false,
    model: "openai-codex/gpt-6.2-sol",
    channel: "openai-codex",
    contextWindow: 400_000,
    summary: {
      totalSteps: 2,
      totalTurns: 2,
      cumulativeInput: 8_000,
      cumulativeCacheRead: 76_000,
      cumulativeCacheWrite: 0,
      cumulativeOutput: 1_200,
      cumulativeTotal: 85_200,
      cacheHitRate: 76_000 / 84_000,
      livePromptTokens: 48_000,
      peakPromptTokens: 48_000,
      compactionCount: 0,
      contextEditCount: 0,
      modelSwitchCount: 0,
      hasRecordedSystem: true,
    },
    timing: {
      available: true,
      mode: "3-part",
      totalActiveMs: 8_400,
      ttftMs: 1_200,
      ttftCalls: 2,
      decodeMs: 4_800,
      decodeCalls: 2,
      toolMs: 2_400,
      toolRuns: 2,
      compactionMs: null,
      compactionRuns: 0,
      tps: 250,
      tpsBasis: "output / decode",
    },
    timeline: withOlder
      ? {
          totalSteps: 2,
          loadedRange: { firstStep: 2, lastStep: 2 },
          hasOlder: true,
          olderCount: 1,
          nextBeforeStep: 2,
          steps: [step2],
        }
      : {
          totalSteps: 2,
          loadedRange: { firstStep: 1, lastStep: 1 },
          hasOlder: false,
          olderCount: 0,
          nextBeforeStep: null,
          steps: [step1],
        },
    browser: withOlder
      ? {
          step: 2,
          isLive: true,
          measuredPromptTokens: 48_000,
          estimatedTotalTokens: 42_000,
          unestimatedTokens: 6_000,
          categories: [
            {
              id: "tool",
              name: "Tool Results",
              estimatedTokens: 30_000,
              recorded: true,
              items: [
                {
                  id: "entry:t2",
                  category: "tool",
                  step: 2,
                  tag: "read",
                  label: "webview/vite.budget.ts",
                  timestamp: Date.UTC(2026, 4, 22, 10, 5),
                  estimatedTokens: 30_000,
                  ok: true,
                  durationMs: 120,
                  lineCount: 2,
                  preview: "export const LIMIT = 900000;",
                  previewKind: "code",
                  language: "ts",
                  hasMoreBody: true,
                },
                {
                  id: "entry:t3",
                  category: "tool",
                  step: 3,
                  tag: "bash",
                  label: "service/src/index.ts",
                  timestamp: Date.UTC(2026, 4, 22, 10, 6),
                  estimatedTokens: 1_200,
                  ok: true,
                  durationMs: 40,
                  lineCount: 1,
                  preview: "ok",
                  previewKind: "text",
                  hasMoreBody: false,
                },
              ],
            },
          ],
        }
      : null,
  });
  const rawBody: SessionContextItemBody = {
    itemId: "entry:t2",
    title: "webview/vite.budget.ts",
    step: 2,
    category: "tool",
    estimatedTokens: 30_000,
    lineCount: 2,
    truncated: false,
    source: "pi-session",
    previewKind: "code",
    language: "ts",
    content: "export const LIMIT = 900000;\nexport const OK = true;",
  };
  const older = deferred<Response>();
  const refreshReply = deferred<Response>();
  const reopenReply = deferred<Response>();
  let holdRefresh: "none" | "reopen" | "refresh" = "none";
  let requestedOlder = false;
  let native: SessionContextResponse | null = null;
  const contextPath = `/api/workspaces/${encodeURIComponent(session.id)}/context`;
  const itemPath = `${contextPath}/item`;
  boot(async (url) => {
    const { pathname, searchParams } = usageUrl(url);
    if (pathname === itemPath)
      return Response.json(
        native ? { ...rawBody, source: "codex-rollout", sessionKey: native.sessionKey } : rawBody,
      );
    if (pathname === contextPath && native) return Response.json(native);
    if (pathname !== contextPath) return notFound();
    if (!searchParams.get("beforeStep")) {
      if (holdRefresh === "reopen") return reopenReply.promise;
      if (holdRefresh === "refresh") return refreshReply.promise;
      return Response.json(basePayload(true));
    }
    if (!requestedOlder) {
      requestedOlder = true;
      return older.promise;
    }
    return Response.json(basePayload(false));
  });

  const opener = page.getByRole("button", { name: "Session context" });
  const filesTab = page.getByRole("button", { name: "Files", exact: true });
  await opener.click();
  const panel = page.getByRole("complementary", { name: "Session context" });
  await expect
    .element(panel.getByTitle("Maximise over the chat"))
    .toHaveAttribute("aria-pressed", "false");
  await expect.element(panel.getByText("Session Tokens", { exact: true })).toBeVisible();
  await expect.element(panel.getByText("TPS 250 tok/s", { exact: true })).toBeVisible();
  const timelineScroll = panel.element().querySelector<HTMLElement>(".ctx-tl-scroll")!;
  const timelineSvg = timelineScroll.querySelector("svg")!;
  expect(Number(timelineSvg.getAttribute("width"))).toBe(Math.round(timelineScroll.clientWidth));
  const sharedPanelNode = panel.element();
  await filesTab.click();
  await expect.element(page.getByRole("complementary", { name: "Files" })).toBeVisible();
  expect(page.getByRole("complementary", { name: "Files" }).element()).toBe(sharedPanelNode);
  expect(document.activeElement).toBe(sharedPanelNode);
  expect(document.querySelector("[data-exiting]")).toBeNull();
  holdRefresh = "reopen";
  await opener.click();
  expect(panel.element()).toBe(sharedPanelNode);
  expect(document.activeElement).toBe(sharedPanelNode);
  expect(panel.element().textContent).not.toContain("Loading session context…");
  await expect.element(panel.getByText("Session Tokens", { exact: true })).toBeVisible();
  reopenReply.resolve(Response.json(basePayload(true)));
  await expect.element(panel.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
  holdRefresh = "none";
  const agents = panel.getByRole("group", { name: "Workspace agent" });
  for (const { name } of session.agents) {
    await expect.element(agents.getByRole("button", { name, exact: true })).toBeInTheDocument();
  }

  const refresh = panel.getByRole("button", { name: "Refresh", exact: true });
  const maximize = panel.getByTitle("Maximise over the chat");
  expect(refresh.element().parentElement?.tagName).toBe("HEADER");
  expect(refresh.element().nextElementSibling).toBe(maximize.element());
  holdRefresh = "refresh";
  await refresh.click();
  await expect.element(refresh).toBeDisabled();
  const refreshed = basePayload(true);
  refreshed.timing.tps = 315;
  refreshReply.resolve(Response.json(refreshed));
  await expect.element(refresh).toBeEnabled();
  await expect.element(panel.getByText("TPS 315 tok/s", { exact: true })).toBeVisible();
  holdRefresh = "none";

  await maximize.click();
  await expect
    .element(panel.getByTitle("Back beside the chat"))
    .toHaveAttribute("aria-pressed", "true");
  await panel.getByTitle("Back beside the chat").click();
  await expect
    .element(panel.getByTitle("Maximise over the chat"))
    .toHaveAttribute("aria-pressed", "false");

  const loadOlder = panel.getByRole("button", { name: "Load older (1)" });
  await loadOlder.click();
  older.resolve(Response.json(basePayload(false)));
  await expect.element(loadOlder).not.toBeInTheDocument();

  const rowLabels = () =>
    [...panel.element().querySelectorAll(".ctx-item-label")].map((el) => el.textContent?.trim());
  const sort = panel.getByRole("button", { name: "Newest", exact: true });
  await expect.element(sort).toBeVisible();
  expect(rowLabels()).toEqual(["service/src/index.ts", "webview/vite.budget.ts"]);
  await sort.click();
  await expect.element(panel.getByRole("button", { name: "Largest", exact: true })).toBeVisible();
  expect(rowLabels()).toEqual(["webview/vite.budget.ts", "service/src/index.ts"]);

  await panel.getByRole("button", { name: /webview\/vite\.budget\.ts/ }).click();
  await panel.getByRole("button", { name: "Open raw viewer" }).click();
  await expect.element(panel.getByText("export const OK = true;")).toBeVisible();
  await panel.getByRole("button", { name: "Back to browser" }).click();
  await expect.element(panel.getByText("Context Browser", { exact: true })).toBeVisible();

  await panel.getByRole("button", { name: "Close Session context" }).click();
  await expect.element(panel).not.toBeInTheDocument();
  native = { ...basePayload(true), sourceKind: "codex", sessionKey: "thread" };
  native.browser!.categories[0].items[0].ok = null;
  await opener.click();
  await expect.element(panel.getByText("Codex rollout")).toBeVisible();
  await panel.getByRole("button", { name: /webview\/vite\.budget\.ts/ }).click();
  await expect.element(panel.getByText(/^● (OK|Error)$/)).not.toBeInTheDocument();
  await expect.element(panel.getByRole("img", { name: "Tool error" })).not.toBeInTheDocument();
  await panel.getByRole("button", { name: "Open raw viewer" }).click();
  await expect.element(panel.getByText("export const OK = true;")).toBeVisible();
});

it("shows remaining capacity, reset windows, and setup command in the Quota popover", async () => {
  await themedViewport(1280, 800, "light");
  const now = Date.now();
  const reset = new Date(new Date(now).getFullYear() + 1, 11, 27, 23, 45);
  const row = {
    availability: "available" as const,
    observedAt: now,
    windows: [{ label: "5h", usedPct: 40 }],
  };
  const quota: QuotaState = {
    refreshing: false,
    setupCommand: "yaat-service prepare-acp",
    rows: [
      {
        ...row,
        provider: "openai-codex",
        name: "Codex",
        observedAt: now - 3600000,
        windows: [
          { label: "5h", usedPct: 40, resetsAt: now + 7200000 },
          { label: "weekly", usedPct: 95, resetsAt: reset.getTime() },
        ],
      },
      { ...row, provider: "antigravity-acp", name: "Gemini", active: true },
      {
        ...row,
        provider: "antigravity-acp",
        name: "Claude",
        availability: "unavailable",
        reason: "waiting for provider setup",
        windows: [],
      },
      {
        ...row,
        provider: "kimi-coding",
        name: "Kimi",
        windows: [
          ...row.windows,
          { label: "monthly", usedPct: 20, resetsAt: reset.getTime() + 60000 },
        ],
      },
      { ...row, provider: "google-ai-ultra", name: "Ultra", windows: [] },
    ],
  };
  render(
    <div style={{ width: 260, display: "grid" }}>
      <QuotaPanel quota={quota} sidebarOpen connected now={now} />
    </div>,
  );
  const bar = page.getByRole("button", { name: "Quota" });
  await expect.element(bar.getByText("5", { exact: true })).toBeVisible();
  bar.element().focus();
  await userEvent.keyboard("{Enter}");

  const panel = page.getByRole("region", { name: "Quota" });
  await expect.element(panel.getByRole("columnheader", { name: "5H" })).toBeVisible();
  await expect.element(panel.getByRole("columnheader", { name: "7D" })).toBeVisible();
  await expect.element(panel.getByAltText("Codex")).toBeVisible();
  await expect.element(panel.getByText("5%", { exact: true })).toBeVisible();
  await expect.element(panel.getByText("2h", { exact: true })).toBeVisible();
  await expect.element(panel.getByText("12/27 23:45")).toBeVisible();
  await expect.element(panel.getByText("Stale")).toBeVisible();
  const monthly = panel.getByText("1M", { exact: true });
  await expect.element(monthly).toBeVisible();
  expect(monthly.element().closest(".quota-value")).not.toBeNull();
  await expect.element(panel.getByText("12/27 23:46")).toBeVisible();
  await expect.element(panel.getByText(quota.setupCommand!)).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(bar).toHaveAttribute("aria-expanded", "false");
});
