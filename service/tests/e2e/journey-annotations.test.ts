import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import type { ClientWsMessage } from "../../../shared/ws-protocol";
import { runDemoJourney } from "./demo-journey-harness";

it("keeps an editor draft while painting, reviewing and parking selections at phone width", async () => {
  await runDemoJourney("annotations-", { timeout: 10000 }, async (page, { origin, seed }) => {
    await page.goto(`${origin}/?ws=${seed.workspaces.lead}`);
    const input = page.locator(".chat-input");
    const line = page.locator(".message-content p").last();
    await line.waitFor();
    await input.fill("keep my draft");
    const pen = page.getByRole("button", { name: "Selection mode" });
    await pen.hover();
    await page.mouse.down();
    const tools = page.getByRole("group", { name: "Composer tools" });
    await tools.waitFor();
    const attachFiles = tools.getByRole("button", { name: "Attach files" });
    const bounds = await attachFiles.boundingBox();
    await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height / 2, {
      steps: 4,
    });
    const chooser = page.waitForEvent("filechooser");
    await page.mouse.up();
    await (await chooser).setFiles([]);
    expect(await pen.getAttribute("aria-pressed")).toBe("false");
    await pen.click();
    const dock = page.getByRole("region", { name: "Selection toolbar" });
    await dock.waitFor();
    expect(
      await dock.locator(".pick-bar").evaluate((bar) => getComputedStyle(bar).backdropFilter),
    ).toContain("blur(");
    expect(await dock.getAttribute("data-ui-busy")).not.toBeNull();
    await dock.getByRole("button", { name: "Adopt", exact: true }).click();
    await line.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const rect = await line.boundingBox();
    if (!rect) throw Error("Missing reply");
    await page.mouse.move(rect.x + 3, rect.y + 8);
    await page.mouse.down();
    await page.mouse.move(rect.x + 96, rect.y + 8, { steps: 7 });
    await page.mouse.up();
    await page.locator(".ink-strip").first().waitFor();
    await dock.getByRole("button", { name: "Review selections (1)" }).click();
    const done = dock.getByRole("button", { name: "Done", exact: true });
    await done.waitFor();
    await page.setViewportSize({ width: 390, height: 740 });
    const review = dock.getByRole("region", { name: "Selections", exact: true });
    await review.getByRole("button", { name: /change to Revise/i }).click();
    await review.getByRole("button", { name: /change to Ask/i }).waitFor();
    await review.getByRole("button", { name: /Undo/ }).click();
    await review.getByRole("button", { name: /change to Revise/i }).waitFor();
    const grip = dock.getByRole("button", { name: "Move toolbar" });
    await grip.hover();
    await page.mouse.down();
    await page.mouse.move(1, 1, { steps: 5 });
    await page.mouse.up();
    await expect
      .poll(async () => {
        const r = await dock.boundingBox();
        return r && r.x >= 0 && r.y >= 0 && r.x + r.width <= 390 && r.y + r.height <= 740;
      })
      .toBe(true);
    await done.click();
    await page.getByRole("region", { name: "Draft selections" }).waitFor();
    expect(await input.inputValue()).toBe("keep my draft");
    expect(await dock.count()).toBe(0);
    await page.locator(".ink-strip:visible").first().waitFor({ state: "hidden" });

    await page.getByRole("button", { name: "Edit selections" }).click();
    await dock.getByRole("button", { name: "Review selections (1)" }).click();
    await review.waitFor();
    await review.getByRole("button", { name: "Clear all selections" }).click();
    await review.waitFor({ state: "hidden" });
    const empty = dock.getByRole("button", { name: "Review selections (0)" });
    expect(await empty.isDisabled()).toBe(true);
    expect(await empty.getAttribute("aria-expanded")).toBe("false");
    expect(await input.inputValue()).toBe("keep my draft");
  });
}, 30000);

it("keeps a tap distinct from holding and sliding to a tool", async () => {
  await runDemoJourney(
    "pen-tools-",
    { timeout: 6000, hasTouch: true, isMobile: true, viewport: { width: 402, height: 682 } },
    async (page, { origin, seed }) => {
      await page.goto(`${origin}/?ws=${seed.workspaces.lead}`);
      const pen = page.getByRole("button", { name: "Selection mode" });
      const menu = page.getByRole("group", { name: "Composer tools" });
      const input = page.locator("textarea.chat-input");
      await pen.waitFor();
      const start = await input.boundingBox();
      const draft = "我这次真框选一个有问题的地方，正好也跟我们的改动有关，你看看";
      await input.fill(draft);
      const text = await input.boundingBox();
      expect(text?.width).toBe(start?.width);
      expect(text?.x).toBe(start?.x);
      expect(text!.width).toBeGreaterThan(402 / 2);
      const r = await pen.boundingBox();
      const x = r!.x + r!.width / 2,
        y = r!.y + r!.height / 2;
      const client = await page.context().newCDPSession(page);
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", px = x, py = y) =>
        client.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" ? [] : [{ x: px, y: py }],
        });
      await touch("touchStart");
      await touch("touchMove", x + 45, y);
      await touch("touchEnd");
      expect(await pen.getAttribute("aria-pressed")).toBe("false");
      await touch("touchStart");
      await menu.waitFor();
      await touch("touchEnd");
      expect(await menu.isVisible()).toBe(true);
      expect(await pen.getAttribute("aria-pressed")).toBe("false");
      await input.tap();
      await menu.waitFor({ state: "hidden" });
      await touch("touchStart");
      await touch("touchMove", x, y - 20);
      await menu.waitFor();
      const schedule = await menu.getByRole("button", { name: "Schedule a message" }).boundingBox();
      const files = await menu.getByRole("button", { name: "Attach files" }).boundingBox();
      await touch("touchEnd");
      expect(await menu.isVisible()).toBe(true);
      await input.tap();
      await menu.waitFor({ state: "hidden" });

      await touch("touchStart");
      await touch("touchMove", x, y - 20);
      await menu.waitFor();
      await touch("touchMove", x + 240, y - 120);
      await touch("touchEnd");
      await menu.waitFor({ state: "hidden" });
      expect(await pen.getAttribute("aria-pressed")).toBe("false");

      // A held press can slide into Attach and release without another tap.
      await touch("touchStart");
      await menu.waitFor();
      const heldPicker = page.waitForEvent("filechooser");
      await touch("touchMove", x, files!.y + files!.height / 2);
      await touch("touchEnd");
      await (
        await heldPicker
      ).setFiles({
        name: "held.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("attached by touch"),
      });
      await page.getByText("held.txt", { exact: true }).first().waitFor();
      expect(await input.inputValue()).toBe(draft);

      // A quick swipe can reach either action in just one pointermove.
      const picker = page.waitForEvent("filechooser");
      await touch("touchStart");
      await touch("touchMove", files!.x + files!.width / 2, files!.y + files!.height / 2);
      await touch("touchEnd");
      await (await picker).setFiles([]);
      expect(await pen.getAttribute("aria-pressed")).toBe("false");

      await touch("touchStart");
      await touch("touchMove", x, schedule!.y + schedule!.height / 2);
      await touch("touchEnd");
      const dialog = page.getByRole("dialog", { name: "Schedule a message" });
      expect(await dialog.getByRole("textbox", { name: "Message", exact: true }).inputValue()).toBe(
        draft,
      );
      await dialog.getByRole("button", { name: "Close", exact: true }).tap();
      await dialog.waitFor({ state: "hidden" });
      await pen.tap();
      const dock = page.getByRole("region", { name: "Selection toolbar" });
      await dock.waitFor();
      expect(await input.inputValue()).toBe(draft);

      await client.send("Browser.setPermission", {
        permission: { name: "microphone" },
        setting: "denied",
        origin,
      });
      await dock.getByRole("button", { name: "Box selection" }).tap();
      await dock.getByRole("button", { name: "Record a voice note" }).tap();
      const alert = dock.getByRole("alert");
      await alert.waitFor();
      const bounds = await alert.boundingBox();
      expect(bounds!.width).toBeGreaterThan(bounds!.height);
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(402);
      await alert.getByRole("button", { name: "Dismiss voice error" }).tap();
      await alert.waitFor({ state: "hidden" });
    },
  );
}, 30000);

it("sends a Box snapshot an agent can open from its checkout", async () => {
  await runDemoJourney("box-", { timeout: 8000 }, async (page, { origin, seed }) => {
    let content = "";
    let uploaded = "";
    // Observe the real outgoing frame without dispatching a turn to the host account.
    await page.routeWebSocket("**/*", (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((data) => {
        const frame = JSON.parse(data.toString()) as ClientWsMessage;
        if (frame.type === "send_message") {
          content = frame.content;
          uploaded = frame.files?.[0]?.url ?? "";
        } else server.send(data);
      });
    });
    await page.goto(`${origin}/?ws=${seed.workspaces.lead}`);
    const line = page.locator(".message-content p").last();
    await line.waitFor();
    await page.locator(".chat-input").fill("Also check the attachment");
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Selection mode" }).click({ button: "right" });
    await page.getByRole("button", { name: "Attach files" }).click();
    await (
      await picker
    ).setFiles({
      name: "example.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("review"),
    });
    await page.getByRole("button", { name: "Selection mode" }).click();
    const dock = page.getByRole("region", { name: "Selection toolbar" });
    await dock.getByRole("button", { name: "Box selection" }).click();
    await line.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const rect = await line.boundingBox();
    if (!rect) throw Error("Missing reply");
    await page.mouse.move(rect.x, rect.y);
    await page.mouse.down();
    await page.mouse.move(rect.x + 140, rect.y + 60, { steps: 5 });
    await page.mouse.up();
    await dock.getByRole("button", { name: "Review selections (1)" }).waitFor();
    await dock.getByRole("button", { name: "Send selections" }).click();
    await expect.poll(() => content).toContain("snapshot-");
    expect(content).toContain("Also check the attachment");
    expect(uploaded).toMatch(/^uploads\/file-/);
    const file = content.match(/`([^`]+snapshot-[^`]+\.json)`/)?.[1];
    expect(file && isAbsolute(file)).toBe(true);
    const snapshot: unknown = JSON.parse(readFileSync(file!, "utf8"));
    expect(snapshot).toMatchObject({ kind: "region_capture", regions: [expect.any(Object)] });
  });
}, 30000);
