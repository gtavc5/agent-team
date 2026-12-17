import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import type { SeedDemoResult } from "../../../scripts/dev/seed-demo";
import { loadAll, saveWorkspace } from "../../src/workspace/state";
import type { Message } from "../../src/workspace/types";
import { runDemoJourney } from "./demo-journey-harness";

const historySize = 125;
const pressureId = "journey-pressure";
const pressureBody = `Pressure result start\n${"讀取壓力測試\n".repeat(60_000)}Pressure result end`;
let historyIds: string[];
let wakeId: string;
let newestCursor: number;
function prepareHistory(dir: string, { workspaces }: SeedDemoResult) {
  const sessions = loadAll(dir);
  const wake = sessions.find((session) => session.id === workspaces.wake)!;
  wakeId = wake.id;
  const history = wake.messages!;
  const start = history[0].timestamp - historySize;
  const older: Message[] = Array.from({ length: historySize }, (_, i) => ({
    id: `journey-older-${i}`,
    kind: "user",
    agentId: null,
    status: "done",
    timestamp: start + i,
    content: `History entry ${i}`,
  }));
  older[4] = {
    ...older[4],
    id: pressureId,
    kind: "agent",
    agentId: wake.agents[0].id,
    content: "The pressure result is ready.",
    events: [
      {
        kind: "tool_use",
        toolName: "Bash",
        toolUseId: pressureId,
        content: "**Bash** `print synthetic output`\n\nFull pressure command details",
        contentOffset: 0,
        toolResult: pressureBody,
      },
    ],
  };
  const fullHistory = [...older, ...history];
  historyIds = fullHistory.map((m) => `msg-${m.id}`);
  newestCursor = fullHistory.at(-50)!.timestamp;
  fullHistory.at(-51)!.timestamp = newestCursor;
  // HistoryDb preserves sequence numbers for existing rows. Insert the
  // fixture in chronological order instead of appending the older rows.
  saveWorkspace(dir, { ...wake, messages: [] });
  saveWorkspace(dir, { ...wake, messages: fullHistory });
}

const worker = (page: Page, name: string) => page.locator(".task-item", { hasText: name });
it("reads every history window, preserves the reconnect anchor and restores evicted history", async () => {
  let detailRequests = 0;
  let returning = false;
  let resumeNewest: (() => void) | undefined;
  const cursors: unknown[] = [];
  const frame = (raw: Buffer | string) => JSON.parse(raw.toString()) as Record<string, unknown>;
  await runDemoJourney(
    "yaat-reader-",
    { viewport: { width: 1280, height: 800 }, timeout: 7_000 },
    async (page, fixture) => {
      await page.routeWebSocket(`ws://${new URL(fixture.origin).host}/`, (socket) => {
        const upstream = socket.connectToServer();
        socket.onMessage((raw) => {
          const { type, workspaceId, before, messageId } = frame(raw);
          if (type === "load_message_details" && messageId === pressureId) detailRequests++;
          if (returning && workspaceId === wakeId && type === "load_messages") {
            // Hold the routine newest request so it cannot mask the evicted state.
            if (cursors.push(before) === 1 && before == null) {
              resumeNewest = () => upstream.send(raw);
              return;
            }
          }
          upstream.send(raw);
        });
      });
      await page.goto(fixture.origin);
      const wake = worker(page, "wake-up time");
      await wake.click();
      const messages = page.locator(".messages");
      const loaded = (n: number) => messages.locator(`[data-loaded-messages="${n}"]`).waitFor();
      const settle = () =>
        page.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const readRows = () =>
        messages.evaluate((el) => {
          const viewport = el.getBoundingClientRect();
          return Array.from(
            el.querySelectorAll<HTMLElement>("[data-transcript-row] [id^=msg-]"),
            (row) => {
              const rect = row.getBoundingClientRect();
              return {
                id: row.id,
                text: row.innerText,
                top: rect.top - viewport.top,
                visible: rect.bottom > viewport.top && rect.top < viewport.bottom,
              };
            },
          );
        });
      type Row = Awaited<ReturnType<typeof readRows>>[number];
      const visible = async () => (await readRows()).filter((row) => row.visible);
      const contents = (rows: Row[]) => rows.map(({ id, text }) => ({ id, text }));
      const expectSameView = (actual: Row[], expected: Row[]) => {
        expect(contents(actual)).toEqual(contents(expected));
        for (const [i, row] of actual.entries())
          expect(Math.abs(row.top - expected[i].top), row.id).toBeLessThanOrEqual(3);
      };
      const scroll = (next: boolean) =>
        messages.evaluate((el, next) => {
          el.scrollTop = next ? el.scrollTop + Math.floor(el.clientHeight * 0.75) : 0;
        }, next);
      const clipAnchor = (anchor: Locator) =>
        anchor.evaluate((row) => {
          const host = row.closest(".messages")!;
          host.scrollTop += row.getBoundingClientRect().top - host.getBoundingClientRect().top + 12;
        });
      const newestVisible = async () => {
        await loaded(50);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await settle();
        const onScreen = await visible();
        expect(onScreen.at(-1)?.id).toBe(historyIds.at(-1));
        return onScreen;
      };
      const newest = await newestVisible();
      await page.waitForFunction("document.querySelector('.messages').scrollTop >= 80");
      // The true first row is initially in a spacer, immediately after the hint.
      const before = await messages.evaluate(
        (el) =>
          el.querySelector(".history-hint")!.getBoundingClientRect().bottom -
          el.getBoundingClientRect().top +
          el.scrollTop,
      );
      await scroll(false);
      await loaded(101); // One older row shares the newest page cursor.
      await expect
        .poll(async () => {
          const row = (await readRows()).find(({ id }) => id === historyIds.at(-50));
          return Math.abs((row?.top ?? Infinity) - before);
        })
        .toBeLessThanOrEqual(3);
      await scroll(false);
      await loaded(historyIds.length);
      await scroll(false);
      await clipAnchor(messages.locator(`#${historyIds[0]}`));
      await settle();
      const oldest = await visible();
      expect(oldest[0]?.id).toBe(historyIds[0]);
      expect(oldest[0].top).toBeLessThan(0);

      // Close only the scratch server's browser connections, not the server or its history.
      const reconnect = page.waitForEvent("websocket").then((socket) =>
        socket.waitForEvent("framereceived", {
          predicate: ({ payload }) => {
            const { type, workspaceId } = frame(payload);
            return type === "workspace_messages" && workspaceId === wakeId;
          },
          timeout: 7_000,
        }),
      );
      for (const socket of fixture.server["wss"].clients) socket.close(1000, "Journey reconnect");
      await reconnect;
      await settle();
      await loaded(historyIds.length);
      expectSameView(await visible(), oldest);

      const seen: string[] = [];
      for (let step = 0; seen.length < historyIds.length; step++) {
        expect(step).toBeLessThan(historyIds.length);
        const mounted = (await readRows()).map(({ id }) => id);
        const start = historyIds.indexOf(mounted[0]);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(mounted).toEqual(historyIds.slice(start, start + mounted.length));
        expect(mounted.length).toBeLessThanOrEqual(45);
        if (step) expect(start).toBeLessThan(seen.length);
        seen.push(...mounted.slice(seen.length - start));
        await scroll(true);
        await settle();
      }
      expect(seen).toEqual(historyIds);
      await scroll(false);
      await settle();

      const pressure = messages.locator(`#msg-${pressureId}`);
      const output = pressure.locator(".event-result code");
      const openPressure = async () => {
        await pressure.getByRole("button", { name: "Expand steps" }).click();
        await pressure.getByText("Full pressure command details", { exact: true }).waitFor();
        expect(await output.count()).toBe(0);
        await pressure.getByRole("button", { name: /^Result \(/ }).click();
        await expect
          .poll(() => output.evaluate((el, expected) => el.textContent === expected, pressureBody))
          .toBe(true);
      };
      const budget = 1024 * 1024;
      expect(pressureBody.length).toBeLessThan(budget);
      expect(Buffer.byteLength(pressureBody, "utf8")).toBeGreaterThan(budget);
      await openPressure();
      // Scroll to the last line without unfolding one giant text layout.
      await expect
        .poll(() =>
          output.evaluate((code) => {
            const pre = code.closest("pre")!;
            pre.scrollTop = pre.scrollHeight;
            const tail = code.lastElementChild;
            if (!tail || getComputedStyle(tail).contentVisibility !== "auto") return false;
            const range = document.createRange();
            range.selectNodeContents(tail);
            const rects = range.getClientRects();
            const last = rects.item(rects.length - 1);
            const viewport = pre.getBoundingClientRect();
            return !!last && last.top >= viewport.top && last.bottom <= viewport.bottom;
          }),
        )
        .toBe(true);
      expect(detailRequests).toBe(1);
      await pressure
        .locator(".trace-collapse-footer")
        .getByRole("button", { name: "Collapse steps" })
        .click();
      // The closing motion pins the clicked edge until the fold body unmounts.
      await output.waitFor({ state: "detached" });
      await clipAnchor(pressure);
      await settle();
      const anchor = (await visible())[0];
      expect(anchor.id).toBe(`msg-${pressureId}`);
      expect(anchor.top).toBeLessThan(0);
      await worker(page, "mobile panels").click();
      await messages.getByText(/sheet 头部已经改好/).waitFor();
      const bytes = await messages
        .locator("[data-inactive-transcript-bytes]")
        .getAttribute("data-inactive-transcript-bytes");
      expect(bytes).toMatch(/^\d+$/);
      expect(Number(bytes)).toBeLessThanOrEqual(budget);
      returning = true;
      await wake.click();
      await messages.getByText("Loading conversation…", { exact: true }).waitFor();
      expect(await messages.locator("[data-loaded-messages]").count()).toBe(0);
      expect(await pressure.count()).toBe(0);
      resumeNewest!();
      await loaded(historyIds.length);
      await settle();
      const restored = (await visible())[0];
      expect(restored?.id).toBe(anchor.id);
      expect(Math.abs(restored.top - anchor.top)).toBeLessThanOrEqual(3);
      expect(cursors).toEqual([undefined, newestCursor]);
      returning = false;
      await openPressure();
      expect(detailRequests).toBe(2);
      await clipAnchor(pressure.getByRole("button", { name: /^Hide result \(/ }));
      await settle();
      await pressure.getByRole("button", { name: "Hide result", exact: true }).click();
      await output.waitFor({ state: "detached" });
      const trigger = pressure.getByRole("button", { name: /^Result \(/ });
      expect(await trigger.evaluate((el) => el === document.activeElement)).toBe(true);
      expect((await trigger.boundingBox())!.y).toBeGreaterThanOrEqual(
        (await messages.boundingBox())!.y,
      );

      await page.reload();
      expectSameView(await newestVisible(), newest);
    },
    prepareHistory,
  );
}, 40_000);
