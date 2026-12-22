import { render } from "@testing-library/react";
import { QuotaPanel } from "../../src/sidebar/QuotaPanel";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { QuotaState } from "../../../shared/quota";
import type {
  SessionContextItemBody,
  SessionContextResponse,
} from "../../../shared/session-context";
import { initFrame } from "../fakeSocket";
import {
  emulateMotion,
  cleanupSocketApp,
  expectInViewport,
  expectNoHorizontalOverflow,
  mountSocketApp,
} from "../helpers/appBrowserKit";
import { expectSegmentHighlight } from "../helpers/segmented";
import { themedViewport } from "../helpers/browser";
import { deferred } from "../helpers/deferred";
import { agent, workspace } from "../helpers/fixtures";
import { clearUsageOverviewCache } from "../../src/usage/UsageDashboard";
import { overview, overviewResponse, recordsUntil, usageUrl } from "../usageFixtures";
import "../../src/styles.css";

const viewports = [
  { width: 1280, height: 800, theme: "light", mobile: false },
  { width: 390, height: 760, theme: "dark", mobile: true },
];
const session = workspace("local:usage", {
  name: "Usage workspace",
  agents: ["Coder", "Shorekeeper", "Ayanami", "Reviewer with a long name"].map((name, index) =>
    agent(`agent-${index + 1}`, { name, isDefault: index === 0 }),
  ),
});
const notFound = () => new Response(null, { status: 404 });
const unavailable = () => new Response(null, { status: 503 });

function boot(request: typeof fetch = () => Promise.resolve(notFound()), quota?: QuotaState) {
  vi.stubGlobal("fetch", request);
  return mountSocketApp(
    undefined,
    initFrame([session, workspace("ws-123456789", { name: "Design workspace" })], { quota }),
  ).view.container;
}

async function openMobileSidebar(mobile: boolean) {
  if (mobile) await page.getByRole("button", { name: /^Open workspace menu/ }).click();
}

afterEach(() => {
  clearUsageOverviewCache();
  cleanupSocketApp();
});

it.each(viewports)(
  "Usage opens as a BoardPage sheet with switching, spotlight, failure retention and session jump at $width",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
    const failure = deferred<Response>();
    const retry = deferred<Response>();
    let refreshes = 0;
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
    const request = vi.fn<typeof fetch>(async (url) => {
      const { pathname, searchParams } = usageUrl(url);
      if (pathname !== "/api/usage/overview") return notFound();
      if (searchParams.has("refresh")) {
        refreshes += 1;
        return refreshes === 1 ? failure.promise : retry.promise;
      }
      return windowed(searchParams.get("range") ?? "30d");
    });
    boot(request);
    await openMobileSidebar(mobile);
    const opener = page.getByRole("button", { name: "Usage", exact: true });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await expect.element(dialog.getByRole("img", { name: "Token types by UTC day" })).toBeVisible();
    const frame = dialog.element() as HTMLElement;
    await expect.element(dialog.getByText("92.31%", { exact: true })).toBeVisible();

    const range = dialog.getByRole("group", { name: "Range" });
    await expect
      .element(range.getByRole("button", { name: "30d" }))
      .toHaveAttribute("aria-pressed", "true");
    const channelGroup = dialog.getByRole("group", { name: "Vendor" });
    await channelGroup.getByRole("button", { name: "OpenAI" }).click();
    await expect.element(dialog.getByText("UTC day · OpenAI")).toBeVisible();
    let last = usageUrl(request.mock.lastCall![0]).searchParams;
    expect(last.get("channel")).toBe("openai-codex");
    expect(last.get("range")).toBe("30d");

    await range.getByRole("button", { name: "7d" }).click();
    const hourChart = dialog.getByRole("img", { name: "Token types by UTC hour" });
    await expect.element(hourChart).toBeVisible();
    await expect
      .element(dialog.getByText(mobile ? "UTC 6h · hourly · OpenAI" : "UTC 4h · hourly · OpenAI"))
      .toBeVisible();
    expect(hourChart.element().querySelectorAll("g.usage-col")).toHaveLength(mobile ? 28 : 42);
    last = usageUrl(request.mock.lastCall![0]).searchParams;
    expect(last.get("range")).toBe("7d");
    expect(last.get("granularity")).toBe("hour");

    const labels = () =>
      Array.from(
        hourChart.element().querySelectorAll(".usage-x-axis text"),
        (node) => node.textContent,
      );
    if (mobile) {
      await range.getByRole("button", { name: "24h" }).click();
      await expect.element(dialog.getByText("UTC 2h · hourly · OpenAI")).toBeVisible();
      const hours = labels();
      expect(hours.length).toBeGreaterThan(1);
      expect(hours.every((label) => /^\d{2}:\d{2}$/.test(label ?? ""))).toBe(true);
      expect(new Set(hours).size).toBe(hours.length);
      await range.getByRole("button", { name: "90d" }).click();
      await expect.element(dialog.getByText("UTC week · OpenAI")).toBeVisible();
    } else {
      expect(labels()).toEqual(expect.arrayContaining(["29 May", "4 Jun"]));
    }
    await range.getByRole("button", { name: "30d" }).click();
    await expect.element(dialog.getByRole("img", { name: "Token types by UTC day" })).toBeVisible();

    const requestsBeforeSpotlight = request.mock.calls.length;
    await dialog.getByRole("button", { name: /^example-model/ }).click();
    await expect
      .element(dialog.getByRole("img", { name: "Top model families by UTC day" }))
      .toBeVisible();
    await expect
      .poll(() => dialog.element().querySelectorAll(".usage-spot-trap").length)
      .toBeGreaterThan(0);
    expect(request).toHaveBeenCalledTimes(requestsBeforeSpotlight);

    const modelsChart = dialog.getByRole("img", { name: "Top model families by UTC day" });
    const refreshButton = dialog.getByRole("button", { name: "Refresh", exact: true });
    await refreshButton.click();
    await expect.element(dialog.getByText("Updating usage…")).toBeVisible();
    await expect.element(modelsChart).toBeVisible();
    failure.resolve(unavailable());
    await expect.element(dialog.getByText("Update failed; showing previous results")).toBeVisible();
    await expect.element(modelsChart).toBeVisible();
    await refreshButton.click();
    await expect.element(dialog.getByText("Updating usage…")).toBeVisible();
    retry.resolve(windowed("30d"));
    const status = dialog.getByRole("status");
    await expect.element(status).toBeEmptyDOMElement();
    await expect.element(modelsChart).toBeVisible();
    expectNoHorizontalOverflow(1, frame, frame.querySelector(".usage-scroll")!);
    expectInViewport(frame, 1);

    await expect.element(dialog.getByRole("button", { name: /Deleted workspace/ })).toBeDisabled();
    await dialog.getByRole("button", { name: /^Design workspace/ }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    if (mobile)
      await expect
        .element(page.getByRole("button", { name: /^Open workspace menu/ }))
        .toBeVisible();

    await openMobileSidebar(mobile);
    await opener.click();
    await expect.element(dialog.getByRole("img", { name: /by UTC day/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();
  },
);

it.each(viewports)(
  "filters the Google overview with visible, non-overlapping controls at $width",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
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
    await openMobileSidebar(mobile);
    await page.getByRole("button", { name: "Usage", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await dialog.getByRole("button", { name: "Google" }).click();
    const group = dialog.getByRole("group", { name: "Google channels" });
    const heading = dialog.getByRole("heading", { name: "Top models" });
    const agy = group.getByRole("button", { name: "Agy" });
    const native = group.getByRole("button", { name: "Pi-Native" });

    const both = "antigravity-acp,google-ai-ultra";
    const expectFilter = async (agyPressed: boolean, nativePressed: boolean, model: string) => {
      await expect.element(agy).toHaveAttribute("aria-pressed", String(agyPressed));
      await expect.element(native).toHaveAttribute("aria-pressed", String(nativePressed));
      await expect.element(dialog.getByText(model, { exact: true })).toBeVisible();
      await expectSegmentHighlight(group.element());
      await expect
        .element(dialog.getByRole("img", { name: "Token types by UTC day" }))
        .toBeVisible();
    };
    await expectFilter(true, true, both);
    const title = heading.element().getBoundingClientRect();
    const controls = group.element().getBoundingClientRect();
    expect(
      title.right <= controls.left ||
        title.left >= controls.right ||
        title.bottom <= controls.top ||
        title.top >= controls.bottom,
    ).toBe(true);
    for (const bounds of [title, controls]) {
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(document.documentElement.clientWidth);
    }
    expectNoHorizontalOverflow(1, dialog.element(), group.element());

    // Sample the painted button surface above its label, independent of how the highlight is drawn.
    const surface = async (button: typeof agy) => {
      const png = await button.screenshot({ save: false, animations: "disabled" });
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      return Array.from(ctx.getImageData(canvas.width / 2, canvas.height / 8, 1, 1).data);
    };
    const selectedSurface = await surface(native);
    await agy.click();
    await expectFilter(false, true, "google-ai-ultra");
    expect(await surface(native)).toEqual(selectedSurface);
    expect(await surface(agy)).not.toEqual(selectedSurface);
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
  },
);

it("keeps all six mobile channels reachable in the scrolling selector at 390px", async () => {
  await themedViewport(390, 760, "dark");
  const channels = [
    "openai-codex",
    "antigravity-acp",
    "kimi-coding",
    "channel-four",
    "channel-five",
    "a-very-long-custom-channel-id",
  ];
  const request = vi.fn<typeof fetch>(() =>
    Promise.resolve(overviewResponse({ availableChannels: channels })),
  );
  boot(request);
  await openMobileSidebar(true);
  await page.getByRole("button", { name: "Usage", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Usage" });
  await expect.element(dialog.getByRole("img", { name: "Token types by UTC day" })).toBeVisible();
  const frame = dialog.element() as HTMLElement;
  const selector = frame.querySelector<HTMLElement>(".usage-channel")!;
  expect(selector.scrollWidth).toBeGreaterThan(selector.clientWidth);
  const final = dialog
    .getByRole("group", { name: "Vendor" })
    .getByRole("button", { name: "a-very-long-custom-channel-id" });
  selector.scrollLeft = selector.scrollWidth;
  await expect.element(final).toBeVisible();
  await final.click();
  await expect
    .poll(() => usageUrl(request.mock.lastCall![0]).searchParams.get("channel"))
    .toBe("a-very-long-custom-channel-id");
  expectNoHorizontalOverflow(1, frame, frame.querySelector(".usage-scroll")!);
});

it.each(viewports)(
  "Session context opens docked on desktop, maximizes on demand, loads older steps, and previews raw items at $width ($theme)",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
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
      agents: [
        {
          id: "agent-1",
          name: "Coder",
          avatar: "🤖",
          color: "#4285f4",
          model: "openai-codex/gpt-6.2-sol",
          isDefault: true,
          backend: "pi",
        },
      ],
      selectedAgentId: "agent-1",
      clearCount: 0,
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
      if (!searchParams.get("beforeStep")) return Response.json(basePayload(true));
      if (!requestedOlder) {
        requestedOlder = true;
        return older.promise;
      }
      return Response.json(basePayload(false));
    });

    const rail = page.elementLocator(
      document.querySelector(mobile ? ".header-rail" : ".side-rail")!,
    );
    const opener = rail.getByRole("button", { name: "Session context" });
    expectInViewport(opener.element(), 1);
    await opener.click();
    const panel = page.getByRole("complementary", { name: "Session context" });
    expectInViewport(panel.element(), 1);
    if (!mobile) {
      await expect
        .element(panel.getByTitle("Maximise over the chat"))
        .toHaveAttribute("aria-pressed", "false");
    }
    await expect.element(panel.getByText("Session Tokens", { exact: true })).toBeVisible();
    await expect.element(panel.getByText("TPS 250 tok/s", { exact: true })).toBeVisible();
    const selector = panel.getByRole("group", { name: "Workspace agent" }).element();
    await expectSegmentHighlight(selector);
    const refresh = panel
      .getByRole("button", { name: "Refresh" })
      .element()
      .getBoundingClientRect();
    expect(refresh.left).toBeGreaterThan(selector.getBoundingClientRect().right);
    expect(refresh.top).toBeLessThan(selector.getBoundingClientRect().bottom);
    const tabs = selector.querySelectorAll("button");
    expect(tabs).toHaveLength(4);
    for (const tab of tabs) {
      const hit = tab.getBoundingClientRect();
      const avatar = tab.querySelector(".agent-avatar")!.getBoundingClientRect();
      const name = tab.querySelector(".clip")!.getBoundingClientRect();
      expect(hit.height).toBeGreaterThanOrEqual(44);
      expect(avatar.width).toBeGreaterThanOrEqual(24);
      expect(avatar.bottom).toBeLessThanOrEqual(name.top);
      expect(name.right).toBeLessThanOrEqual(hit.right);
    }
    const input = panel.getByRole("textbox", { name: "Filter by tool or arguments" }).element();
    const well = input.closest("label")!.getBoundingClientRect();
    const sort = panel.getByRole("button", { name: "Largest ↓" }).element().getBoundingClientRect();
    expect(parseFloat(getComputedStyle(input).fontSize)).toBeGreaterThanOrEqual(16);
    expect(well.height).toBeGreaterThanOrEqual(36);
    expect(well.top).toBeCloseTo(sort.top, 0);
    expect(well.bottom).toBeCloseTo(sort.bottom, 0);
    expect(well.right).toBeLessThan(sort.left);
    expectNoHorizontalOverflow(1, panel.element().querySelector(".side-panel-body")!);

    if (!mobile) {
      await panel.getByTitle("Maximise over the chat").click();
      await expect
        .element(panel.getByTitle("Back beside the chat"))
        .toHaveAttribute("aria-pressed", "true");
      await panel.getByTitle("Back beside the chat").click();
      // The timeline reflows as the host narrows, moving Load older during the click.
      await Promise.all(
        panel
          .element()
          .parentElement!.getAnimations()
          .map((a) => a.finished),
      );
    }

    const loadOlder = panel.getByRole("button", { name: "← Load older (1)" });
    await loadOlder.click();
    older.resolve(Response.json(basePayload(false)));
    await expect.element(loadOlder).not.toBeInTheDocument();

    await panel.getByRole("button", { name: /webview\/vite\.budget\.ts/ }).click();
    await panel.getByRole("button", { name: "Open raw viewer" }).click();
    await expect.element(panel.getByText("export const OK = true;")).toBeVisible();
    await panel.getByRole("button", { name: "← Back to browser" }).click();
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
    expectNoHorizontalOverflow(1, panel.element().querySelector(".side-panel-body")!);
    await panel.getByRole("button", { name: "Open raw viewer" }).click();
    await expect.element(panel.getByText("export const OK = true;")).toBeVisible();
  },
);

it.each(viewports)(
  "shows remaining capacity and all reset windows in one Quota popover at $width",
  async ({ width, height, theme }) => {
    await themedViewport(width, height, theme);
    const now = Date.now();
    await emulateMotion("no-preference");
    onTestFinished(async () => {
      await emulateMotion();
    });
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
    const logos = ["Codex", "Agy: Gemini", "Agy: Claude", "Kimi", "Google AI Ultra"].map(
      (name) => bar.getByAltText(name).element() as HTMLImageElement,
    );
    await Promise.all(logos.map((logo) => logo.decode()));
    const labels = logos.map((logo) => logo.getBoundingClientRect());
    expect(labels.every((rect) => rect.width > 0 && rect.height > 0)).toBe(true);
    expect(
      labels.every(
        (rect, i) => rect.top === labels[0].top && (!i || rect.left >= labels[i - 1].right),
      ),
    ).toBe(true);
    await expect.element(bar.getByText("5", { exact: true })).toBeVisible();
    bar.element().focus();
    await userEvent.keyboard("{Enter}");
    const panel = page.getByRole("region", { name: "Quota" });
    await expect.element(panel.getByRole("columnheader", { name: "5H" })).toBeVisible();
    await expect.element(panel.getByRole("columnheader", { name: "7D" })).toBeVisible();
    const columnWidth = (name: string) =>
      panel.getByRole("columnheader", { name }).element().getBoundingClientRect().width;
    expect(columnWidth("5H") / columnWidth("7D")).toBeCloseTo(1, 1);
    await expect.element(panel.getByAltText("Codex")).toBeVisible();
    await expect.element(panel.getByText("5%", { exact: true })).toBeVisible();
    await expect.element(panel.getByText("2h", { exact: true })).toBeVisible();
    await expect.element(panel.getByText("12/27 23:45")).toBeVisible();
    await expect.element(panel.getByText("Stale")).toBeVisible();
    await expect.element(panel.getByText("1M", { exact: true })).toBeVisible();
    await expect.element(panel.getByText("12/27 23:46")).toBeVisible();
    const providerHeight = (name: string) =>
      panel.getByAltText(name).element().closest("tbody")!.getBoundingClientRect().height;
    expect(providerHeight("Kimi") / providerHeight("Agy: Gemini")).toBeCloseTo(1, 1);
    await expect.element(panel.getByText(quota.setupCommand!)).toBeVisible();
    expectInViewport(panel.element(), 1);
    expectNoHorizontalOverflow(1, bar.element(), panel.element());
    await userEvent.keyboard("{Escape}");
    await expect.element(bar).toHaveAttribute("aria-expanded", "false");
    // Capture dismissal synchronously, before the top layer is removed.
    await bar.click();
    await expect.element(bar).toHaveAttribute("aria-expanded", "true");
    const surface = panel.element() as HTMLElement;
    await Promise.all(surface.getAnimations().map((animation) => animation.finished));
    const open = surface.getBoundingClientRect();
    surface.hidePopover();
    const closing = surface.getBoundingClientRect();
    expect(closing.bottom).toBeGreaterThan(open.bottom - open.height / 4);
    expect(closing.width).toBeGreaterThan(open.width * 0.9);
  },
);

function rectsOverlap(a: DOMRect, b: DOMRect): boolean {
  return (
    a.left < b.right - 0.5 &&
    a.right > b.left + 0.5 &&
    a.top < b.bottom - 0.5 &&
    a.bottom > b.top + 0.5
  );
}

it("Usage hugs content on tall desktop (2285x1165) with aligned 5-column rankings, crisp SVG circles, and clean KPIs", async () => {
  await themedViewport(2285, 1165, "light");
  const request = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      overviewResponse({
        input: 168_871_441,
        cacheRead: 3_266_510_681,
        cacheWrite: 0,
        output: 24_690_903,
        count: 24_252,
        unpriced: 112,
        costs: { reported: 0, "channel-estimate": 677.59, "api-equivalent": 234.59 },
      }),
    ),
  );
  boot(request);
  await page.getByRole("button", { name: "Usage", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Usage" });
  await expect
    .element(dialog.getByRole("heading", { name: "Token usage over time" }))
    .toBeVisible();

  const frame = dialog.element() as HTMLElement;
  const head = frame.querySelector<HTMLElement>(".usage-head")!;
  const overviewEl = frame.querySelector<HTMLElement>(".usage-overview")!;
  const frameRect = frame.getBoundingClientRect();
  const contentHeight =
    head.getBoundingClientRect().height + overviewEl.getBoundingClientRect().height;
  // Measure element boxes: sheet hugs content instead of forcing a 90vh slab with ~350px bottom void.
  expect(frameRect.height).toBeLessThan(1165 * 0.85);
  expect(frameRect.height - contentHeight).toBeLessThanOrEqual(24);

  // KPI cleanup: $0 Reported omitted, compact cache-read subtitle with exact title tooltip.
  await expect.element(dialog.getByText("Reported")).not.toBeInTheDocument();
  await expect.element(dialog.getByText("Channel")).toBeVisible();
  await expect.element(dialog.getByText("API-equiv")).toBeVisible();
  const cacheSub = dialog.getByText("3.3B / 3.4B prompt tokens");
  await expect.element(cacheSub).toBeVisible();
  expect(cacheSub.element().getAttribute("title")).toBe(
    "3,266,510,681 / 3,435,382,122 prompt tokens",
  );

  // 5-column ranking alignment: rightmost token cell aligns with pane & workspace tail footer.
  const sessionPane = frame.querySelectorAll<HTMLElement>(".usage-rank-pane")[1];
  const row = sessionPane.querySelector<HTMLElement>(".usage-rank-row")!;
  const tokRect = row.querySelector<HTMLElement>(".usage-rank-tok")!.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  expect(rowRect.right - tokRect.right).toBeLessThanOrEqual(16);
  const foot = sessionPane.querySelector<HTMLElement>(".usage-rank-foot")!;
  expect(foot.textContent).toContain("All 2 workspaces listed");
  const footVal = foot.querySelector<HTMLElement>("strong")!;
  expect(footVal.textContent).toBe("0");
  expect(Math.abs(footVal.getBoundingClientRect().right - tokRect.right)).toBeLessThanOrEqual(2);
  expect(sessionPane.querySelector(".usage-rank-unattributed")).toBeNull();

  // Undistorted pixel-space SVG with crisp circular node markers.
  const svg = frame.querySelector<SVGSVGElement>(".usage-plot svg")!;
  const circle = svg.querySelector<SVGCircleElement>(".usage-share-point")!;
  const cr = circle.getBoundingClientRect();
  expect(Math.abs(cr.width - cr.height)).toBeLessThanOrEqual(0.5);
  expectNoHorizontalOverflow(1, frame, frame.querySelector(".usage-scroll")!);
});

it.each(viewports)(
  "Top sessions renders tail footer and unattributed header indicator with zero height change and no overflow at $width",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
    boot((url) => {
      const { pathname, searchParams } = usageUrl(url);
      if (pathname !== "/api/usage/overview") return Promise.resolve(notFound());
      if (!searchParams.has("refresh")) return Promise.resolve(overviewResponse());
      return Promise.resolve(
        overviewResponse({
          otherSessions: { count: 2, tokens: 15_000 },
          unattributed: {
            tokens: 48_200,
            calls: 3,
            sources: {
              pi: { calls: 2, tokens: 40_000 },
              codex: { calls: 1, tokens: 8_200 },
            },
          },
        }),
      );
    });
    await openMobileSidebar(mobile);
    await page.getByRole("button", { name: "Usage", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await expect.element(dialog.getByRole("heading", { name: "Top sessions" })).toBeVisible();

    const frame = dialog.element() as HTMLElement;
    await Promise.all(frame.getAnimations().map((a) => a.finished));
    const sessionPane = frame.querySelectorAll<HTMLElement>(".usage-rank-pane")[1];
    const sessionHead = sessionPane.querySelector<HTMLElement>(".usage-rank-head")!;
    expect(sessionPane.querySelector(".usage-rank-unattributed")).toBeNull();
    await expect.element(dialog.getByText("All 2 workspaces listed")).toBeVisible();

    const paneHeightBefore = sessionPane.getBoundingClientRect().height;
    const headHeightBefore = sessionHead.getBoundingClientRect().height;

    await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.element(dialog.getByText("48.2K unattributed")).toBeVisible();
    await expect.element(dialog.getByText("Other 2 workspaces")).toBeVisible();
    expect(sessionPane.querySelector(".usage-rank-foot strong")?.textContent).toBe("15K");

    const warn = sessionPane.querySelector<HTMLElement>(".usage-rank-unattributed")!;
    const expectedTitle = "3 unattributed calls · pi (2 calls, 40K), codex (1 call, 8.2K)";
    expect(warn.getAttribute("title")).toBe(expectedTitle);
    expect(warn.getAttribute("aria-label")).toBe(expectedTitle);
    expect(warn.tabIndex).toBe(0);

    // Zero height increase on the Top sessions pane and header.
    expect(
      Math.abs(sessionPane.getBoundingClientRect().height - paneHeightBefore),
    ).toBeLessThanOrEqual(0.5);
    expect(
      Math.abs(sessionHead.getBoundingClientRect().height - headHeightBefore),
    ).toBeLessThanOrEqual(0.5);

    // Single-line non-overlapping header items and zero horizontal overflow on desktop and mobile.
    sessionHead.scrollIntoView({ block: "nearest" });
    const headingRect = sessionHead.querySelector("h3")!.getBoundingClientRect();
    const hintRect = sessionHead.querySelector(".usage-rank-hint")!.getBoundingClientRect();
    const warnRect = warn.getBoundingClientRect();
    expect(rectsOverlap(headingRect, hintRect)).toBe(false);
    expect(rectsOverlap(hintRect, warnRect)).toBe(false);
    expect(rectsOverlap(headingRect, warnRect)).toBe(false);
    expectInViewport(warn, 1);
    expectNoHorizontalOverflow(1, frame, frame.querySelector(".usage-scroll")!, sessionHead);
  },
);

it("Session Context fits 371px docked timing cleanly without overlap and expands timeline when maximized at 2285x1165", async () => {
  await themedViewport(2285, 1165, "light");
  localStorage.setItem("filesPanelWidth", "371");
  try {
    const contextPath = `/api/workspaces/${encodeURIComponent(session.id)}/context`;
    const step: SessionContextResponse["timeline"]["steps"][number] = {
      step: 1,
      turn: 1,
      entryId: "e1",
      timestamp: Date.UTC(2026, 4, 22, 10, 5),
      model: "antigravity-acp/gemini-4-neon",
      promptTokens: 190_600,
      inputTokens: 12_000,
      cacheReadTokens: 178_600,
      cacheWriteTokens: 0,
      outputTokens: 2_400,
      deltaTokens: 12_000,
      durationMs: 14_000,
      ttftMs: 1_200,
      decodeMs: 9_800,
      toolMs: 3_000,
      event: null,
      categories: [
        { id: "system", tokens: 30_000 },
        { id: "tool", tokens: 120_000 },
      ],
      unestimatedTokens: 40_600,
      userSummary: "Check layout",
      toolName: "read_file",
      toolSummary: "SessionContext.css",
      replySummary: "Verified.",
    };
    const payload: SessionContextResponse = {
      workspaceId: session.id,
      workspaceName: session.name,
      agents: [
        {
          id: "agent-1",
          name: "Lead",
          avatar: "🤖",
          color: "#4285f4",
          model: "antigravity-acp/gemini-4-neon",
          isDefault: true,
          backend: "pi",
        },
      ],
      selectedAgentId: "agent-1",
      clearCount: 2,
      selectedEpochId: "current",
      epochs: [
        {
          id: "current",
          current: true,
          backend: "pi",
          model: "antigravity-acp/gemini-4-neon",
          clearedAt: null,
          lastPromptTokens: 190_600,
        },
        {
          id: "epoch-before-clear",
          current: false,
          backend: "pi",
          model: "antigravity-acp/gemini-4-neon",
          clearedAt: Date.UTC(2026, 4, 21, 9, 45),
          lastPromptTokens: 175_000,
        },
      ],
      retiredSessionsLimit: 15,
      status: "ok",
      sourceKind: "pi",
      partial: false,
      model: "antigravity-acp/gemini-4-neon",
      channel: "antigravity-acp",
      contextWindow: 450_000,
      summary: {
        totalSteps: 39,
        totalTurns: 9,
        cumulativeInput: 220_700,
        cumulativeCacheRead: 6_300_000,
        cumulativeCacheWrite: 0,
        cumulativeOutput: 51_700,
        cumulativeTotal: 6_572_400,
        cacheHitRate: 0.966,
        livePromptTokens: 190_600,
        peakPromptTokens: 190_600,
        compactionCount: 0,
        contextEditCount: 0,
        modelSwitchCount: 0,
        hasRecordedSystem: true,
      },
      timing: {
        available: true,
        mode: "3-part",
        totalActiveMs: 629_000, // 10m 29s
        ttftMs: 42_000,
        ttftCalls: 39,
        decodeMs: 345_000, // 5m 45s
        decodeCalls: 39,
        toolMs: 182_000, // 3m 2s
        toolRuns: 83,
        compactionMs: 60_000, // 1m 0s
        compactionRuns: 2,
        tps: 81,
        tpsBasis: "output / model",
      },
      timeline: {
        totalSteps: 1,
        loadedRange: { firstStep: 1, lastStep: 1 },
        hasOlder: false,
        olderCount: 0,
        nextBeforeStep: null,
        steps: [step],
      },
      browser: {
        step: 1,
        isLive: true,
        measuredPromptTokens: 190_600,
        estimatedTotalTokens: 150_000,
        unestimatedTokens: 40_600,
        categories: [
          {
            id: "tool",
            name: "Tool Results",
            estimatedTokens: 120_000,
            recorded: true,
            items: [],
          },
        ],
      },
    };
    boot((url) => {
      const { pathname } = usageUrl(url);
      return Promise.resolve(pathname === contextPath ? Response.json(payload) : notFound());
    });

    const opener = page
      .elementLocator(document.querySelector(".side-rail")!)
      .getByRole("button", { name: "Session context" });
    await opener.click();
    const panel = page.getByRole("complementary", { name: "Session context" });
    await expect.element(panel.getByText("10m 29s")).toBeVisible();

    // Opens docked by default at the saved 371px width.
    const panelEl = panel.element() as HTMLElement;
    // The content can become visible while its host is still transitioning the docked width.
    await Promise.all(panelEl.parentElement!.getAnimations().map((a) => a.finished));
    expect(panelEl.getBoundingClientRect().width).toBeCloseTo(371, 0);
    await expect.element(panel.getByRole("combobox", { name: "Context epoch" })).toBeVisible();
    await expect.element(panel.getByText("Cleared 2×", { exact: true })).toBeVisible();
    const epoch = panel.getByRole("combobox", { name: "Context epoch" }).element();
    expect(epoch.getBoundingClientRect().height).toBeGreaterThanOrEqual(36);
    await expect.element(panel.getByText(payload.model!, { exact: true })).toBeVisible();
    // Measure element boxes in Timing Stats: zero overlap or overflow at 371px.
    const timingPane = panelEl.querySelector<HTMLElement>('section[aria-label="Timing stats"]')!;
    const paneRect = timingPane.getBoundingClientRect();
    const donutRect = timingPane
      .querySelector<HTMLElement>(".ctx-donut-box")!
      .getBoundingClientRect();
    const rows = [...timingPane.querySelectorAll<HTMLElement>(".ctx-tg-row")];
    expect(rows).toHaveLength(4);
    const compactionRow = rows.find((row) =>
      row.querySelector(".ctx-tg-name")?.textContent?.includes("Compaction"),
    )!;
    expect(compactionRow.querySelector(".ctx-tg-sub")?.textContent).toBe("1m 0s · 2 runs");
    expect(compactionRow.querySelector(".ctx-tg-pct")?.textContent).toBe("9.5%");
    expect(timingPane.querySelectorAll("circle[data-bucket]")).toHaveLength(4);
    for (const row of rows) {
      const nameRect = row.querySelector<HTMLElement>(".ctx-tg-name")!.getBoundingClientRect();
      const subRect = row.querySelector<HTMLElement>(".ctx-tg-sub")!.getBoundingClientRect();
      const pctRect = row.querySelector<HTMLElement>(".ctx-tg-pct")!.getBoundingClientRect();
      expect(rectsOverlap(nameRect, pctRect)).toBe(false);
      expect(rectsOverlap(subRect, pctRect)).toBe(false);
      expect(rectsOverlap(nameRect, subRect)).toBe(false);
      expect(rectsOverlap(donutRect, nameRect)).toBe(false);
      expect(rectsOverlap(donutRect, subRect)).toBe(false);
      expect(subRect.right).toBeLessThanOrEqual(paneRect.right + 1);
      expect(pctRect.right).toBeLessThanOrEqual(paneRect.right + 1);
    }
    expectNoHorizontalOverflow(1, panelEl.querySelector(".side-panel-body")!, timingPane);

    // Maximize at 2285x1165: Context Timeline fills the exact vertical space after header, legend,
    // and pane padding (both Duration on and off), and Timing Stats switches cleanly to single-row tracks.
    await panel.getByTitle("Maximise over the chat").click();
    const tlViewport = panelEl.querySelector<HTMLElement>(".ctx-tl-viewport")!;
    const tlPane = panelEl.querySelector<HTMLElement>(".ctx-timeline-pane")!;
    const tlLegend = tlPane.querySelector<HTMLElement>(".ctx-tl-legend")!;
    await expect.poll(() => tlViewport.getBoundingClientRect().height).toBeGreaterThanOrEqual(600);
    await expect
      .poll(() => tlPane.getBoundingClientRect().bottom - tlLegend.getBoundingClientRect().bottom)
      .toBeLessThanOrEqual(24);
    const maxTimingRows = [...timingPane.querySelectorAll<HTMLElement>(".ctx-tg-row")];
    const maxNameRects = maxTimingRows.map((r) =>
      r.querySelector<HTMLElement>(".ctx-tg-name")!.getBoundingClientRect(),
    );
    for (let i = 0; i < maxTimingRows.length; i++) {
      const r = maxTimingRows[i];
      const nameR = maxNameRects[i];
      const subR = r.querySelector<HTMLElement>(".ctx-tg-sub")!.getBoundingClientRect();
      const pctR = r.querySelector<HTMLElement>(".ctx-tg-pct")!.getBoundingClientRect();
      expect(rectsOverlap(nameR, subR)).toBe(false);
      expect(rectsOverlap(subR, pctR)).toBe(false);
      expect(rectsOverlap(nameR, pctR)).toBe(false);
      expect(Math.abs(nameR.top - pctR.top)).toBeLessThanOrEqual(4);
      if (i > 0) expect(nameR.top).toBeGreaterThan(maxNameRects[i - 1].bottom - 1);
    }
    // Toggling Duration off keeps the maximized timeline filling down to the pane's bottom padding.
    await panel.getByRole("button", { name: "Duration" }).click();
    await expect
      .poll(() => tlPane.getBoundingClientRect().bottom - tlLegend.getBoundingClientRect().bottom)
      .toBeLessThanOrEqual(24);
    await panel.getByRole("button", { name: "Duration" }).click();

    // A compact timeline leaves its legend in view after resizing from maximized desktop.
    await themedViewport(390, 844, "light");
    await expect
      .poll(() => tlViewport.getBoundingClientRect().height)
      .toBeLessThan(innerHeight / 2);
    expectNoHorizontalOverflow(1, tlViewport);
  } finally {
    localStorage.removeItem("filesPanelWidth");
  }
});
