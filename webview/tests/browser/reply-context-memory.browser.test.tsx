import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import "../../src/styles.css";
import { initFrame } from "../fakeSocket";
import { button, cleanupSocketApp, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { agent, message, workspace } from "../helpers/fixtures";

afterEach(cleanupSocketApp);

it.each([
  [1280, 800, "light"],
  [390, 844, "dark"],
] as const)(
  "opens reply context and memory on a %ipx %ipx %s viewport",
  async (width, height, theme) => {
    await themedViewport(width, height, theme);
    const ws = workspace("Recall", {
      agents: [agent("a"), agent("b", { name: "Reviewer", isDefault: false })],
    });
    const summaryRequests: string[] = [];
    const fetchReal = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const value = input instanceof Request ? input.url : String(input);
      const url = new URL(value, location.href);
      if (!url.pathname.endsWith("/api/memory/session-summary")) return fetchReal(input, init);
      const agentId = url.searchParams.get("agentId")!;
      summaryRequests.push(agentId);
      return Promise.resolve(
        Response.json({
          workspaceId: ws.id,
          workspaceName: ws.name,
          selectedAgentId: agentId,
          agents: [],
          archived: false,
          memoryEnabled: false,
        }),
      );
    });
    const { sock } = mountSocketApp(ws.id, initFrame([ws]));
    const receive = socketReceiver(sock);
    receive.historyPage(ws.id, [
      message("question", { kind: "user", content: "Review the release plan." }),
      message("reply", {
        agentId: "b",
        context: { tokens: 50_000, window: 500_000, estimated: true },
        content: "I found one change to make.",
        memory: {
          traceId: "trace-review",
          active: 3,
          entries: [
            { cardId: "checklist", version: 1, title: "Release checklist", action: "injected" },
            { cardId: "plan", version: 2, title: "Release plan", action: "updated" },
            { cardId: "old", version: 1, title: "Old plan", action: "revoked" },
          ],
          fallback: "timeout",
          vectorMs: 1800,
        },
      }),
    ]);
    const chip = button(
      "Context estimate: 50,000 / 500,000 tokens (estimated), Active memories: 3, text search only",
    );
    await expect.element(chip).toHaveTextContent("10% / 500k3");
    const popover = page.getByRole("dialog", { name: "Reply context and memory" });
    await chip.click();
    await expect.element(popover.getByText("Context estimate", { exact: true })).toBeVisible();
    await expect.element(popover.getByText(/50.000 \/ 500.000 tokens \(estimated\)/)).toBeVisible();
    for (const label of [
      "Memory recall for this reply",
      "This turn",
      "Release checklist",
      "injected",
      "Release plan",
      "updated",
      "Old plan",
      "revoked",
      "Carried: 2 cards",
      "Text search only — semantic search timed out (1800 ms).",
    ]) {
      await expect.element(popover.getByText(label, { exact: true })).toBeVisible();
    }
    await expect.element(popover).toHaveFocus();
    const panel = popover.element();
    await userEvent.keyboard("{Escape}");
    expect(panel.matches(":popover-open")).toBe(false);
    await expect.element(chip).toHaveFocus();

    await chip.click();
    await expect.element(popover).toHaveFocus();
    await page.getByText("Review the release plan.", { exact: true }).click();
    expect(panel.matches(":popover-open")).toBe(false);
    expect(summaryRequests).toEqual([]);

    await chip.click();
    await button("Open Memory", popover).click();
    expect(panel.matches(":popover-open")).toBe(false);
    await expect.element(button("Close Memory")).toBeVisible();
    await expect.poll(() => summaryRequests.at(-1)).toBe("b");
  },
);
