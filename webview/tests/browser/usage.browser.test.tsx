import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { QuotaState } from "../../../shared/quota";
import type { SessionStatsPage, StatsTurn } from "../../../shared/session-stats";
import { initFrame } from "../fakeSocket";
import {
  cleanupSocketApp,
  expectInViewport,
  expectNoHorizontalOverflow,
  mountSocketApp,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { paintedContrast } from "../helpers/contrast";
import { deferred } from "../helpers/deferred";
import { workspace } from "../helpers/fixtures";
import {
  journeyResponse,
  observation,
  overview,
  overviewResponse,
  usageUrl,
} from "../usageFixtures";
import "../../src/styles.css";

const viewports = [
  { width: 1280, height: 800, theme: "light", mobile: false },
  { width: 390, height: 760, theme: "dark", mobile: true },
];
const session = workspace("local:usage", { name: "Usage workspace" });
const notFound = () => new Response(null, { status: 404 });
const unavailable = () => new Response(null, { status: 503 });

function boot(request: typeof fetch = () => Promise.resolve(notFound()), quota?: QuotaState) {
  vi.stubGlobal("fetch", request);
  return mountSocketApp(undefined, initFrame([session], { quota })).view.container;
}

async function openMobileSidebar(mobile: boolean) {
  if (mobile) await page.getByRole("button", { name: /^Open workspace menu/ }).click();
}

async function tabTo(element: HTMLElement) {
  for (let count = 0; count < 20 && document.activeElement !== element; count++) {
    await userEvent.keyboard("{Tab}");
  }
  expect(document.activeElement).toBe(element);
  expect(element.matches(":focus-visible")).toBe(true);
}

async function wheelDown(scroller: HTMLElement) {
  const before = scroller.scrollTop;
  await page.elementLocator(scroller).wheel({ delta: { y: 48 } });
  await expect.poll(() => scroller.scrollTop).toBeGreaterThan(before);
}

afterEach(cleanupSocketApp);

it.each(viewports)(
  "Usage retains readable Records, scroll and focus from a filter failure through Refresh at $width",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
    const failure = deferred<Response>();
    const retry = deferred<Response>();
    const records = Array.from({ length: 30 }, (_, index) =>
      index === 0
        ? observation
        : {
            ...observation,
            id: `receipt-${index}`,
            model: `model-${index}`,
            timestamp: observation.timestamp - index * 60_000,
          },
    );
    const channelValue = "a&b";
    const request = vi.fn<typeof fetch>(async (url) => {
      const { pathname, searchParams } = usageUrl(url);
      if (pathname === "/api/usage/overview")
        return overviewResponse({ trend: overview.trend.slice(1) });
      if (pathname !== "/api/usage/journey") return notFound();
      if (searchParams.get("channel") === channelValue) {
        return searchParams.has("refresh") ? retry.promise : failure.promise;
      }
      return journeyResponse(records, { total: 31 });
    });
    boot(request);
    await openMobileSidebar(mobile);
    const opener = page.getByRole("button", { name: "Usage", exact: true });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "Usage dashboard" });
    const chart = dialog.getByRole("img", { name: "Token types by UTC day" });
    await expect.element(chart).toBeVisible();
    await expect.element(dialog.getByText("90%", { exact: true })).toBeVisible();
    const line = chart.element().querySelector(".usage-share-foreground .usage-share-point")!;
    const plotBox = chart.element().getBoundingClientRect();
    const pointBox = line.getBoundingClientRect();
    expect((pointBox.top - plotBox.top) / plotBox.height).toBeCloseTo(0.2);

    const views = dialog.getByRole("group", { name: "Usage views" }).element();
    // The lazy Usage override keeps Board's responsive view order out of this dialog.
    expect(getComputedStyle(views).order).toBe("0");
    expect(getComputedStyle(dialog.element()).paddingTop).toBe(mobile ? "14px" : "22px");
    const recordsTab = dialog.getByRole("button", { name: "Records" });
    await recordsTab.click();
    const list = dialog.getByRole("list", { name: "Recorded observations and events" });
    const summary = list.getByText(observation.model, { exact: true });
    await expect.element(summary).toBeVisible();
    const frame = dialog.element() as HTMLElement;
    const body = frame.querySelector<HTMLElement>(".usage-body")!;
    const disclosure = summary.element().closest("summary")!;
    const receipt = list.getByText(observation.id, { exact: true });
    await expect.element(receipt).not.toBeVisible();
    await document.fonts.ready;

    const surface = getComputedStyle(frame).backgroundColor;
    const expectDisclosureContrast = () => {
      const ratio = paintedContrast(
        getComputedStyle(disclosure, "::after").color,
        [surface, getComputedStyle(disclosure).backgroundColor],
        { opaque: true, validateColors: true },
      );
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    };
    await page.elementLocator(disclosure).hover();
    expect(disclosure.matches(":hover")).toBe(true);
    expectDisclosureContrast();
    await recordsTab.hover();
    await tabTo(disclosure);
    await userEvent.keyboard("{Enter}");
    await expect.element(receipt).toBeVisible();
    expectDisclosureContrast();
    await userEvent.keyboard("{Enter}");
    await expect.element(receipt).not.toBeVisible();

    const pages = dialog.getByRole("form", { name: "Record pages" });
    const next = pages.getByRole("button", { name: "Next" });
    await expect.element(next).toBeEnabled();
    await dialog.getByText("Filters", { exact: true }).click();
    const channel = dialog.getByRole("textbox", { name: "Channel contains" });
    const requestsBeforeDraft = request.mock.calls.length;
    await channel.fill(`  ${channelValue}  `);
    expect(request).toHaveBeenCalledTimes(requestsBeforeDraft);
    await wheelDown(body);
    const scrollTop = body.scrollTop;
    const actions = frame.querySelector<HTMLElement>(".usage-actions")!;
    const status = dialog.getByRole("status");
    const refreshButton = dialog.getByRole("button", { name: "Refresh", exact: true });

    await userEvent.keyboard("{Enter}");
    await expect.element(status).toHaveTextContent("Updating usage…");
    expect(body).toHaveAttribute("aria-busy", "true");
    await expect.element(channel).toHaveFocus();
    await expect.element(summary).toBeVisible();
    await expect.element(next).toBeDisabled();
    expect(body.scrollTop).toBe(scrollTop);

    failure.resolve(unavailable());
    await expect.element(status).toHaveTextContent("Update failed; showing previous results");
    expect(body).toHaveAttribute("aria-busy", "false");
    await expect.element(channel).toHaveFocus();
    await expect.element(summary).toBeVisible();
    await expect.element(next).toBeDisabled();
    expect(body.scrollTop).toBe(scrollTop);
    expectInViewport(frame, 1);
    expectInViewport(refreshButton.element(), 1);
    expectNoHorizontalOverflow(1, frame, body, actions);

    await refreshButton.click();
    await expect.element(status).toHaveTextContent("Updating usage…");
    await expect.element(refreshButton).toHaveFocus();
    expect(body.scrollTop).toBe(scrollTop);
    retry.resolve(
      journeyResponse([{ ...observation, model: "Filtered model", channel: channelValue }]),
    );
    await expect.element(list.getByText("Filtered model", { exact: true })).toBeVisible();
    await expect.element(summary).not.toBeInTheDocument();
    await expect.element(status).toBeEmptyDOMElement();
    await expect.element(refreshButton).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();
  },
);

it.each([...viewports, { ...viewports[1], theme: "light" }])(
  "Session stats keeps an expanded turn readable while retrying older turns at $width ($theme)",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
    const longModel = `provider/${"long-model-name-".repeat(8)}`;
    const turns: StatsTurn[] = Array.from({ length: 20 }, (_, index) => ({
      turnId: `turn-${21 - index}`,
      trigger: index === 0 ? "manual" : "wake",
      steps: index === 0 ? [{ stepId: "model", kind: "model", model: longModel }] : [],
    }));
    const older = deferred<Response>();
    let requestedOlder = false;
    const statsPage = (rows: StatsTurn[], offset: number) =>
      Response.json({ turns: rows, total: 21, offset, limit: 20 } satisfies SessionStatsPage);
    const statsPath = `/api/workspaces/${encodeURIComponent(session.id)}/stats`;
    boot(async (url) => {
      const { pathname, searchParams } = usageUrl(url);
      if (pathname !== statsPath) return notFound();
      const offset = Number(searchParams.get("offset"));
      if (!offset) return statsPage(turns, offset);
      if (!requestedOlder) {
        requestedOlder = true;
        return older.promise;
      }
      return statsPage([{ turnId: "earliest-turn", trigger: "wake", steps: [] }], offset);
    });

    const rail = page.elementLocator(
      document.querySelector(mobile ? ".header-rail" : ".side-rail")!,
    );
    const opener = rail.getByRole("button", { name: "Session stats" });
    expectInViewport(opener.element(), 1);
    await opener.click();
    const panel = page.getByRole("complementary", { name: "Session stats" });
    expectInViewport(panel.element(), 1);
    await panel.getByText(/Turn \d+: manual \(1 step\)/).click();
    const step = panel.getByText("1. Model", { exact: true });
    const details = panel.getByText(longModel, { exact: true });
    await expect.element(details).not.toBeVisible();
    if (mobile) expect(step.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await tabTo(step.element() as HTMLElement);
    await userEvent.keyboard("{Enter}");
    await expect.element(details).toBeVisible();
    expectNoHorizontalOverflow(1, panel.element().querySelector(".side-panel-body")!);

    const loadOlder = panel.getByRole("button", { name: "Load older turns" });
    await loadOlder.click();
    await expect.element(loadOlder).toBeDisabled();
    await expect.element(details).toBeVisible();
    older.resolve(unavailable());
    await expect
      .element(panel.getByRole("alert"))
      .toHaveTextContent("Could not load session stats.");
    await panel.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.element(panel.getByRole("alert")).not.toBeInTheDocument();
    await expect.element(loadOlder).not.toBeInTheDocument();
    await expect.element(details).toBeVisible();
    await panel.getByText("Turn 1: wake (0 steps)", { exact: true }).click();
    await expect.element(panel.getByText("earliest-turn", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Close Session stats" }).click();
    await expect.element(panel).not.toBeInTheDocument();
  },
);

it.each(viewports)(
  "Quota exposes window details and the ACP setup boundary inline at $width",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
    const now = Date.now();
    const quota: QuotaState = {
      refreshing: false,
      acpPrepareStep: "yaat-service prepare-acp",
      rows: [
        {
          provider: "openai-codex",
          name: "Codex",
          availability: "available",
          observedAt: now - 15_000,
          windows: [{ label: "5h", usedPct: 40, resetsAt: now + 2 * 3_600_000 }],
        },
        {
          provider: "antigravity-acp",
          name: "",
          availability: "unavailable",
          reason: "waiting for ACP setup",
          observedAt: 0,
          windows: [],
        },
      ],
    };
    const app = boot(undefined, quota);
    await openMobileSidebar(mobile);
    const panel = page.getByRole("region", { name: "Quota used" });
    const codex = panel.getByRole("button", { name: /^Codex/ });
    await expect.element(codex).toHaveAttribute("aria-expanded", "false");
    await codex.click();
    await expect.element(codex).toHaveAttribute("aria-expanded", "true");
    const windowDetail = panel.getByText("40% used", { exact: true });
    await expect.element(windowDetail).toBeVisible();
    await expect.element(panel.getByText(/Resets /)).toBeVisible();
    await expect.element(codex).toHaveFocus();
    await userEvent.keyboard(" ");
    await expect.element(codex).toHaveAttribute("aria-expanded", "false");
    // The grid track stays mounted to animate closed; inert and clipping make
    // its details inaccessible and invisible immediately.
    const closedDetails = document.getElementById(codex.element().getAttribute("aria-controls")!)!;
    await expect.poll(() => closedDetails.getBoundingClientRect().height).toBe(0);
    expect(getComputedStyle(closedDetails).opacity).toBe("0");
    expect(closedDetails.getAttribute("aria-hidden")).toBe("true");
    expect(closedDetails.hasAttribute("inert")).toBe(true);

    const acp = panel.getByRole("button", { name: /waiting for setup/ });
    await tabTo(acp.element() as HTMLElement);
    await userEvent.keyboard("{Enter}");
    await expect.element(acp).toHaveAttribute("aria-expanded", "true");
    const setup = panel.getByText(quota.acpPrepareStep!, { exact: true });
    await expect.element(setup).toBeVisible();
    await expect.element(panel.getByText(/Waiting for explicit ACP setup/)).toBeVisible();
    await expect.element(acp).toHaveFocus();
    const sidebar = app.querySelector<HTMLElement>(".sidebar")!;
    const box = setup.element().getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(sidebar.getBoundingClientRect().left);
    expect(box.right).toBeLessThanOrEqual(sidebar.getBoundingClientRect().right + 1);
    expect(box.top).toBeGreaterThanOrEqual(acp.element().getBoundingClientRect().bottom);
    expectInViewport(panel.element(), 1);
    expectNoHorizontalOverflow(1, sidebar, panel.element());
    if (mobile) expect(acp.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
  },
);
