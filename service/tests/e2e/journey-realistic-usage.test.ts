import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Locator, Page } from "playwright";
import { expect, it, vi } from "vitest";
import { ObjectiveStore } from "../../src/project/objectives";
import { ProjectStore } from "../../src/project/store";
import type { Server } from "../../src/server/server";
import { PiRpcClient } from "../../src/session/pi-rpc";
import type { Message, WorkspaceState } from "../../src/workspace/types";
import { PiRpcPlayer } from "../snap/pi-rpc-player";
import { piOps, playPi, queueTape, recordedPrompt } from "../snap/queue-tape";
import { expectEquivalent, stableGeometry, transcriptState } from "./pilot-assertions";
import {
  pilotBrowser,
  pilotModel,
  refreshSession,
  sandboxAgent,
  selectSession,
} from "./pilot-browser";

function initLightweightRepo(cwd: string): string {
  mkdirSync(join(cwd, "src"), { recursive: true });
  const targetFile = join(cwd, "src", "sample.ts");
  writeFileSync(targetFile, "export const value = 1;\nexport const status = 'ready';\n");
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd,
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "commit.gpgsign",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "tag.gpgsign",
        GIT_CONFIG_VALUE_1: "false",
      },
    });
  git(["init", "-q"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial"]);
  // Leave one real working-tree edit so the Changes/Diff panel renders a diff.
  writeFileSync(targetFile, "export const value = 2;\nexport const status = 'updated';\n");
  return targetFile;
}

type TraceEvent = NonNullable<Message["events"]>[number];

function heavyTraceEvents(stepCount: number, toolOutputBody: string): TraceEvent[] {
  const events: TraceEvent[] = [];
  for (let i = 0; i < stepCount - 1; i++) {
    events.push({
      kind: "tool_use",
      toolName: i % 2 === 0 ? "Read" : "Bash",
      toolUseId: `step-${i}`,
      content:
        i % 2 === 0
          ? `**Read** \`src/module-${i}.ts\``
          : `**Bash** \`check step ${i}\`\n\nSynthetic check detail ${i}`,
      contentOffset: 0,
      toolResult: `Step ${i} output ok`,
    });
  }
  events.push({
    kind: "tool_use",
    toolName: "Bash",
    toolUseId: "step-heavy-output",
    content: "**Bash** `run diagnostic report`\n\nHeavy diagnostic command details",
    contentOffset: 0,
    toolResult: toolOutputBody,
  });
  return events;
}

const QUOTE_TARGET_TEXT = "Quoted target summary: confirm follow-up verification passes.";

function buildHeavyHistory(
  agentId: string,
  count: number,
  stepCount: number,
  linkedFile: string,
  toolOutputBody: string,
): Message[] {
  const baseTs = 1_700_000_000_000;
  const rows: Message[] = Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? {
          id: `hist-u-${i}`,
          kind: "user",
          agentId: null,
          status: "done",
          timestamp: baseTs + i * 1000,
          content: `Synthetic prompt ${i + 1}: verify status of check ${i + 1}.`,
        }
      : {
          id: `hist-a-${i}`,
          kind: "agent",
          agentId,
          status: "done",
          timestamp: baseTs + i * 1000,
          content: `Synthetic reply ${i + 1}: check ${i + 1} completed with clean state.`,
        },
  );
  const href = pathToFileURL(linkedFile).href;
  rows.push({
    id: "hist-heavy-trace",
    kind: "agent",
    agentId,
    status: "done",
    timestamp: baseTs + count * 1000,
    content: [
      `Heavy diagnostic complete. Inspect [sample.ts](${href}#L1-L2).`,
      "",
      "| Metric | Value | Status |",
      "| --- | --- | --- |",
      "| Latency | 42ms | ok |",
      "| Overflow | 0px | ok |",
    ].join("\n"),
    events: heavyTraceEvents(stepCount, toolOutputBody),
  });
  // Trailing messages keep reading-anchor checks mid-transcript rather than clamped at bottom.
  for (let i = 0; i < 6; i++) {
    rows.push({
      id: `hist-tail-${i}`,
      kind: i % 2 === 0 ? "user" : "agent",
      agentId: i % 2 === 0 ? null : agentId,
      status: "done",
      timestamp: baseTs + (count + 1 + i) * 1000,
      content: `Trailing follow-up ${i + 1}: verifying scroll room below the heavy trace.`,
    });
  }
  rows.push({
    id: "hist-quote-target",
    kind: "agent",
    agentId,
    status: "done",
    timestamp: baseTs + (count + 7) * 1000,
    content: QUOTE_TARGET_TEXT,
  });
  return rows;
}

function seedWorkspace(
  root: string,
  spec: {
    id: string;
    name: string;
    project: string;
    projectId: string;
    role: "lead" | "worker";
    cwd: string;
    createdAt: number;
    agentId: string;
    archivedAt?: number;
    messages: Message[];
  },
): WorkspaceState {
  return {
    id: spec.id,
    name: spec.name,
    project: spec.project,
    hostId: "local",
    cwd: spec.cwd,
    createdAt: spec.createdAt,
    ...(spec.archivedAt ? { archivedAt: spec.archivedAt } : {}),
    projectLink: { projectId: spec.projectId, role: spec.role },
    agents: [sandboxAgent(root, spec.cwd, spec.agentId)],
    messages: spec.messages,
  };
}

function seedProject(root: string, id: string, name: string, cwd: string, leadWorkspaceId: string) {
  const store = new ProjectStore(root);
  store.save({
    schemaVersion: 2,
    status: "active",
    id,
    name,
    root: cwd,
    createdAt: 1,
    lead: { hostId: "local", workspaceId: leadWorkspaceId },
    leadWorkspaceId,
  });
  return store;
}

async function expectNoOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() =>
    Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
  );
  expect(overflow, `${label}: horizontal overflow`).toBeLessThanOrEqual(1);
}

async function expectMountedRowsBounded(page: Page, label: string) {
  const mounted = await page.locator(".messages [data-transcript-row]").count();
  expect(mounted, `${label}: mounted transcript rows`).toBeGreaterThan(0);
  expect(mounted, `${label}: mounted transcript rows`).toBeLessThanOrEqual(45);
}

async function expectHittable(locator: Locator, label: string) {
  await locator.waitFor({ state: "visible" });
  const hit = await locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return { ok: false, reason: "zero-size" };
    if (
      r.left < -1 ||
      r.top < -1 ||
      r.right > window.innerWidth + 1 ||
      r.bottom > window.innerHeight + 1
    )
      return { ok: false, reason: "outside-viewport" };
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      ok: !!top && (el === top || el.contains(top)),
      reason: top ? `${top.tagName}.${top.className}` : "none",
    };
  });
  expect(hit, `${label} should be visible and hittable`).toEqual({ ok: true, reason: hit.reason });
}

const settle = (page: Page) =>
  page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );

function basicTurnTape() {
  const ops = piOps("basic-turn");
  const promptIdx = ops.findIndex((e) => "sent" in e && e.sent.type === "prompt");
  const prompt = recordedPrompt(ops[promptIdx]);
  return {
    prompt,
    playQuoted: async (player: PiRpcPlayer, quotedText: string, source = "Pilot Agent") => {
      await playPi(player, ops.slice(0, promptIdx));
      await player.expect({
        type: "prompt",
        message: `[Quoted from ${source}]:\n${quotedText}\n\n${prompt}`,
      });
      await playPi(player, ops.slice(promptIdx + 1));
      player.finish();
    },
  };
}

async function reconnectWorkspace(page: Page, server: Server, workspaceId: string, reason: string) {
  const reconnect = page.waitForEvent("websocket");
  for (const socket of server["wss"].clients) socket.close(1000, reason);
  const ws = await reconnect;
  await ws.waitForEvent("framereceived", {
    predicate: ({ payload }) => {
      const frame = JSON.parse(payload.toString()) as { type: string; workspaceId?: string };
      return frame.type === "workspace_messages" && frame.workspaceId === workspaceId;
    },
    timeout: 6_000,
  });
}

async function verifyTraceHeaderRoundTrip(page: Page, heavyRow: Locator) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await heavyRow.evaluate((el) => {
    const scroller = el.closest(".messages")!;
    scroller.scrollTop +=
      el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 40;
  });
  await settle(page);
  const before = await stableGeometry(page, "#msg-hist-heavy-trace");
  expect(await heavyRow.locator(".event-result code").count()).toBe(0);
  const headerToggle = heavyRow.locator(".step-header .trace-header-toggle");
  await headerToggle.click();
  await heavyRow.getByText("Heavy diagnostic command details", { exact: true }).waitFor();
  await settle(page);
  const expanded = await stableGeometry(page, "#msg-hist-heavy-trace");
  expect(Math.abs(expanded.anchor - before.anchor)).toBeLessThanOrEqual(3);
  await headerToggle.click();
  await heavyRow
    .getByText("Heavy diagnostic command details", { exact: true })
    .waitFor({ state: "detached" });
  await settle(page);
  const collapsed = await stableGeometry(page, "#msg-hist-heavy-trace");
  expect(Math.abs(collapsed.anchor - before.anchor)).toBeLessThanOrEqual(3);
  return { headerToggle, collapsed };
}

async function verifyLazyTraceOutputAndFooterCollapse(
  page: Page,
  heavyRow: Locator,
  headerToggle: Locator,
  expectedOutput: string,
  label: string,
) {
  await headerToggle.click();
  await heavyRow.getByText("Heavy diagnostic command details", { exact: true }).waitFor();
  await heavyRow
    .getByRole("button", { name: /^Result \(/ })
    .last()
    .click();
  const resultCode = heavyRow.locator(".event-result code").last();
  await expect
    .poll(() => resultCode.evaluate((el, expected) => el.textContent === expected, expectedOutput))
    .toBe(true);
  await expectNoOverflow(page, `${label} expanded`);
  await heavyRow
    .locator(".trace-collapse-footer")
    .getByRole("button", { name: "Collapse steps" })
    .click();
  await resultCode.waitFor({ state: "detached" });
  await heavyRow.waitFor({ state: "visible" });
}

// Grounded in aggregate real-user behavior (queue cancel + Archive->Stop stability,
// fire-and-switch 6-switch bursts while streaming, heavy 60-step traces with 20KB lazy
// outputs, quotes, file:// links, Markdown tables, mid-stream reconnect, and reload parity).
it("desktop queue cancel, fire-and-switch burst, 60-step trace, quote send, and reconnect preserve isolation and parity", async () => {
  const tape = queueTape();
  const basic = basicTurnTape();
  const cancelledText = tape.prompt(2);
  const heavyOutputBody = `DIAG_START\n${"metric-line-0123456789abcdef\n".repeat(720)}DIAG_END`;
  expect(Buffer.byteLength(heavyOutputBody, "utf8")).toBeGreaterThan(20_000);

  let repoDir: string;
  let livePlayer: PiRpcPlayer | undefined;
  let quotePlayer: PiRpcPlayer | undefined;
  try {
    await pilotBrowser(
      (root) => {
        appendFileSync(join(root, "config.toml"), "\n[telemetry]\nenabled = true\n");
        repoDir = join(root, "repo");
        initLightweightRepo(repoDir);
        const liveDir = join(root, "live-dir");
        const quoteDir = join(root, "quote-dir");
        mkdirSync(liveDir);
        mkdirSync(join(quoteDir, "src"), { recursive: true });
        const linkedFile = join(quoteDir, "src", "sample.ts");
        writeFileSync(linkedFile, "export const value = 2;\nexport const status = 'updated';\n");

        livePlayer = new PiRpcPlayer(liveDir, pilotModel, 100_000);
        quotePlayer = new PiRpcPlayer(quoteDir, pilotModel, 100_000);
        vi.spyOn(PiRpcClient, "spawn").mockImplementation((options) =>
          options!.cwd === liveDir ? livePlayer!.connect(options!) : quotePlayer!.connect(options!),
        );

        seedProject(root, "realistic-desktop", "Realistic Desktop", repoDir, "ws-alpha");

        return [
          seedWorkspace(root, {
            id: "ws-live",
            name: "Live Stream",
            project: "Realistic Desktop",
            projectId: "realistic-desktop",
            role: "worker",
            cwd: liveDir,
            createdAt: 1,
            agentId: "agent-live",
            messages: [
              {
                id: "live-seed",
                kind: "user",
                agentId: null,
                status: "done",
                timestamp: 10,
                content: "Live workspace anchor marker",
              },
            ],
          }),
          seedWorkspace(root, {
            id: "ws-heavy",
            name: "Heavy Trace",
            project: "Realistic Desktop",
            projectId: "realistic-desktop",
            role: "worker",
            cwd: quoteDir,
            createdAt: 2,
            agentId: "agent-heavy",
            messages: buildHeavyHistory("agent-heavy", 62, 60, linkedFile, heavyOutputBody),
          }),
          seedWorkspace(root, {
            id: "ws-alpha",
            name: "Peer Alpha",
            project: "Realistic Desktop",
            projectId: "realistic-desktop",
            role: "lead",
            cwd: repoDir,
            createdAt: 3,
            agentId: "agent-alpha",
            messages: [
              {
                id: "alpha-msg",
                kind: "agent",
                agentId: "agent-alpha",
                status: "done",
                timestamp: 20,
                content: "Alpha isolated marker",
              },
            ],
          }),
          seedWorkspace(root, {
            id: "ws-beta",
            name: "Peer Beta",
            project: "Realistic Desktop",
            projectId: "realistic-desktop",
            role: "worker",
            cwd: repoDir,
            createdAt: 4,
            agentId: "agent-beta",
            messages: [
              {
                id: "beta-msg",
                kind: "agent",
                agentId: "agent-beta",
                status: "done",
                timestamp: 30,
                content: "Beta isolated marker",
              },
            ],
          }),
          seedWorkspace(root, {
            id: "ws-archived",
            name: "Archived Sibling",
            project: "Realistic Desktop",
            projectId: "realistic-desktop",
            role: "worker",
            cwd: repoDir,
            createdAt: 5,
            archivedAt: 100,
            agentId: "agent-arch",
            messages: [
              {
                id: "arch-msg",
                kind: "agent",
                agentId: "agent-arch",
                status: "done",
                timestamp: 40,
                content: "Archived sibling marker",
              },
            ],
          }),
        ];
      },
      async (page, server) => {
        const messages = page.locator(".messages");
        const composer = page.locator("textarea.chat-input");
        const send = async (text: string) => {
          expect(text).not.toBe("");
          await composer.fill(text);
          await composer.press("Enter");
          await messages.getByText(text, { exact: true }).waitFor();
        };
        const row = (text: string) => messages.locator(".message-user").filter({ hasText: text });
        const remove = (text: string) => row(text).getByTitle("Remove from queue", { exact: true });

        await messages.getByText("Live workspace anchor marker", { exact: true }).waitFor();

        // Check Archive -> Stop transition keeps the agent identity stationary in Agents panel.
        const agents = page.getByRole("complementary", { name: "Agents" });
        const sessionAction = (name: string) => agents.getByRole("button", { name, exact: true });
        await page.getByRole("button", { name: "Agents and sessions" }).click();
        await sessionAction("Archive").waitFor();
        const agentName = agents.getByText("Pilot Agent", { exact: true });
        const identity = await agentName.boundingBox();

        const firstPrompt = tape.prompt(0);
        await send(firstPrompt);
        await playPi(livePlayer!, tape.first.slice(0, tape.firstResponse));
        await sessionAction("Stop").waitFor();
        expect(await sessionAction("Archive").count()).toBe(0);
        expect((await agentName.boundingBox())!.y).toBe(identity!.y);
        await agents.getByRole("button", { name: "Close Agents", exact: true }).click();
        await expectNoOverflow(page, "desktop live start");

        // Queue two follow-ups, cancel the second, and verify pending reload parity.
        const survivor = tape.prompt(1);
        await send(survivor);
        const imageName = "屏幕截图.png";
        const png = await page.screenshot();
        const chooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "Selection mode" }).click({ button: "right" });
        await page.getByRole("button", { name: "Attach files", exact: true }).click();
        await (await chooser).setFiles({ name: imageName, mimeType: "image/png", buffer: png });
        const upload = page.waitForResponse((res) => new URL(res.url()).pathname === "/upload");
        await send(cancelledText);
        const response = await upload;
        const image = (await response.json()) as { name: string; url: string };
        expect(image.name).toBe(imageName);
        expect(image.url).toMatch(/\.jpg$/);
        const stored = await page.request.get(new URL(image.url, page.url()).href);
        expect(stored.ok()).toBe(true);
        expect((await stored.body()).subarray(0, 3)).toEqual(Buffer.from([255, 216, 255]));
        await row(cancelledText).getByRole("button", { name: imageName }).click();
        const preview = page.getByRole("dialog", { name: imageName });
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          preview.getByRole("link", { name: "Download" }).click(),
        ]);
        expect(download.suggestedFilename()).toBe(imageName);
        expect(readFileSync(await download.path())).toEqual(await stored.body());
        await page.keyboard.press("Escape");
        await preview.waitFor({ state: "detached" });
        expect(await page.getByRole("complementary", { name: "Files" }).count()).toBe(0);
        await remove(survivor).waitFor();
        await remove(cancelledText).waitFor();
        expect(await row(cancelledText).locator(".queued-badge").innerText()).toMatch(/^queued\b/);
        expect(await row(cancelledText).getAttribute("class")).toContain("message-queued");
        await remove(cancelledText).click();
        await row(cancelledText).waitFor({ state: "detached" });
        expect(livePlayer!.sent.filter(({ type }) => type === "prompt")).toHaveLength(1);
        await expect.poll(() => composer.inputValue()).toBe(cancelledText);
        expect(await page.locator(".image-preview-item img").getAttribute("src")).toBe(image.url);
        const pending = await transcriptState(page);
        expect(pending.rows.filter(({ canRemove }) => canRemove)).toHaveLength(1);
        await refreshSession(page, () => remove(survivor).waitFor());
        await expectEquivalent(page, pending);

        // Switch 1 (fire-and-switch while Live Stream is mid-turn with a queued prompt) -> Heavy Trace.
        await selectSession(page, "Heavy Trace");
        const heavyRow = messages.locator("#msg-hist-heavy-trace");
        await heavyRow.waitFor();
        expect(await messages.innerText()).not.toContain(firstPrompt);
        await expectMountedRowsBounded(page, "desktop heavy trace");
        await expectNoOverflow(page, "desktop heavy trace");

        // Verify Markdown table, file:// link, 60-step trace anchor stability, and lazy 20KB output.
        await heavyRow.getByRole("cell", { name: "Latency", exact: true }).waitFor();
        await heavyRow.locator(".file-ref", { hasText: "sample.ts" }).waitFor();
        const { headerToggle } = await verifyTraceHeaderRoundTrip(page, heavyRow);
        await verifyLazyTraceOutputAndFooterCollapse(
          page,
          heavyRow,
          headerToggle,
          heavyOutputBody,
          "desktop heavy trace",
        );

        // Switch 2 -> Lead (Peer Alpha).
        await page
          .locator(".ws-group-project .ws-group-label", { hasText: "Realistic Desktop" })
          .click();
        await messages.getByText("Alpha isolated marker", { exact: true }).waitFor();
        expect(await messages.innerText()).not.toContain(firstPrompt);
        expect(await messages.innerText()).not.toContain("Heavy diagnostic complete");

        const source = messages.locator("#msg-alpha-msg");
        await source.hover();
        await source.getByRole("button", { name: "Quote this message" }).click();
        await page.locator(".quote-bar").waitFor();
        // Switch 3 -> Archived Sibling.
        await page.locator(".ws-archive-toggle").click();
        await page.locator(".task-item-archived", { hasText: "Archived Sibling" }).click();
        await messages.getByText("Archived sibling marker", { exact: true }).waitFor();
        await page.locator(".archived-banner").waitFor();
        expect(await messages.innerText()).not.toContain(firstPrompt);

        // Carry the Lead quote into a worker. Check both live and reloaded jump targets.
        await selectSession(page, "Heavy Trace");
        await page.locator(".quote-bar", { hasText: "Alpha isolated marker" }).waitFor();
        await send(basic.prompt);
        await basic.playQuoted(
          quotePlayer!,
          "Alpha isolated marker",
          `another session "Peer Alpha" (project: Realistic Desktop, cwd: ${repoDir})`,
        );
        await expectMountedRowsBounded(page, "desktop heavy after quote send");
        const reference = messages.getByRole("button", { name: /Jump to quoted message from/ });
        for (const reload of [false, true]) {
          if (reload) {
            await selectSession(page, "Heavy Trace");
            await refreshSession(page, () => reference.waitFor());
          }
          await reference.click();
          await messages.locator("#msg-alpha-msg.message-highlight").waitFor();
        }

        // Switch 5 -> Peer Beta.
        await selectSession(page, "Peer Beta");
        await messages.getByText("Beta isolated marker", { exact: true }).waitFor();
        expect(await messages.innerText()).not.toContain(firstPrompt);
        expect(await messages.innerText()).not.toContain(basic.prompt);

        // Switch 6 -> back to Live Stream while its turn and queued survivor are still active.
        await selectSession(page, "Live Stream");
        await remove(survivor).waitFor();
        expect(await messages.innerText()).not.toContain("Alpha isolated marker");
        expect(await messages.innerText()).not.toContain("Beta isolated marker");
        expect(await messages.innerText()).not.toContain("Heavy diagnostic complete");

        const endpoint = new URL("/api/telemetry/summary", page.url()).href;
        // Disconnect discards unsent telemetry. Read the persisted visit before exercising it.
        await expect
          .poll(
            async () => {
              const report = (await (await page.request.get(endpoint)).json()) as {
                recentChains: { action: string }[][];
              };
              return report.recentChains
                .reverse()
                .flat()
                .map((e) => e.action)
                .filter((a) =>
                  ["chat.quote", "chat.send_quote_cross", "chat.quote_jump"].includes(a),
                );
            },
            { timeout: 10000 },
          )
          .toEqual(["chat.quote", "chat.send_quote_cross", "chat.quote_jump", "chat.quote_jump"]);
        // Drop all server WebSocket connections mid-stream and verify reconnect parity.
        await reconnectWorkspace(page, server, "ws-live", "Mid-stream reconnect");
        await expectEquivalent(page, pending);

        // Finish first turn and dispatch survivor; cancelled prompt must never reach Pi.
        await playPi(livePlayer!, tape.first.slice(tape.firstResponse));
        await messages
          .locator(".message-agent")
          .getByText(tape.firstReply, { exact: true })
          .waitFor();
        await playPi(livePlayer!, tape.second);
        await remove(survivor).waitFor({ state: "detached" });
        await messages.locator(".message-agent").getByText(tape.reply, { exact: true }).waitFor();
        await expect.poll(() => messages.locator(".streaming-dot").count()).toBe(0);
        expect(
          livePlayer!.sent.filter(({ type }) => type === "prompt").map(({ message }) => message),
        ).toEqual([firstPrompt, survivor]);
        livePlayer!.finish();

        const liveSettled = await transcriptState(page);
        expect(liveSettled.rows.filter(({ canRemove }) => canRemove)).toHaveLength(0);
        expect(liveSettled.rows.some((r) => r.text.includes(tape.firstReply))).toBe(true);
        expect(liveSettled.rows.some((r) => r.text.includes(tape.reply))).toBe(true);
        await expectNoOverflow(page, "desktop settled");

        // Post-settlement reconnect & full reload must match the live transcript identically.
        await reconnectWorkspace(page, server, "ws-live", "Settled reconnect");
        await expectEquivalent(page, liveSettled);
        await refreshSession(page, () => row(survivor).waitFor());
        await expectEquivalent(page, liveSettled);
        await expectNoOverflow(page, "desktop reloaded");
      },
    );
  } finally {
    livePlayer?.close();
    quotePlayer?.close();
  }
}, 60_000);

// Grounded in narrow mobile (15.3% of real usage): drawer switch -> Jump-to-latest -> trace
// step/detail/tool toggles -> quote & send -> Files/Diff/Board sheets -> drawer switch back.
it("mobile (390x844) end-to-end drawer, jump-latest, 50-step trace, quote send, and panel sheets stay hittable and anchored", async () => {
  const basic = basicTurnTape();
  const heavyOutputBody = `MOB_START\n${"mobile-diag-row-0123456789\n".repeat(750)}MOB_END`;
  let player: PiRpcPlayer | undefined;

  try {
    await pilotBrowser(
      (root) => {
        const repoDir = join(root, "repo");
        const linkedFile = initLightweightRepo(repoDir);
        player = new PiRpcPlayer(root, pilotModel, 100_000);
        vi.spyOn(PiRpcClient, "spawn").mockImplementation((options) => player!.connect(options!));

        const store = seedProject(root, "realistic-mobile", "Mobile Suite", repoDir, "mob-home");
        new ObjectiveStore(store.objectivesDir("realistic-mobile")).write({
          id: "ui/mobile-flow",
          area: "ui",
          title: "Mobile Flow Verification",
          goal: "Keep narrow mobile interactions anchored and hittable.",
          status: "active",
          priority: "normal",
          dependsOn: [],
          tasks: [],
          decisions: [],
          sessions: [],
          updatedAt: 1,
        });

        return [
          seedWorkspace(root, {
            id: "mob-home",
            name: "Mobile Home",
            project: "Mobile Suite",
            projectId: "realistic-mobile",
            role: "lead",
            cwd: repoDir,
            createdAt: 1,
            agentId: "agent-mob-home",
            messages: [
              {
                id: "mob-home-seed",
                kind: "agent",
                agentId: "agent-mob-home",
                status: "done",
                timestamp: 10,
                content: "Mobile home anchor message.",
              },
            ],
          }),
          seedWorkspace(root, {
            id: "mob-heavy",
            name: "Mobile Heavy",
            project: "Mobile Suite",
            projectId: "realistic-mobile",
            role: "worker",
            cwd: repoDir,
            createdAt: 2,
            agentId: "agent-mob-heavy",
            messages: buildHeavyHistory("agent-mob-heavy", 62, 50, linkedFile, heavyOutputBody),
          }),
        ];
      },
      async (page) => {
        const messages = page.locator(".messages");
        const composer = page.locator("textarea.chat-input");
        const sendBtn = page.locator("button.btn-primary-slot");
        const openDrawer = async () => {
          await page.getByRole("button", { name: /^Open workspace menu/ }).click();
          const sidebar = page.locator(".sidebar.sidebar-open");
          await sidebar.waitFor({ state: "visible" });
          await expect
            .poll(() => sidebar.evaluate((el) => el.getBoundingClientRect().width))
            .toBeGreaterThan(0);
        };
        const expectComposerReady = async (label: string) => {
          await expectHittable(composer, `${label} composer`);
          await expectHittable(sendBtn, `${label} send`);
        };

        await messages.getByText("Mobile home anchor message.", { exact: true }).waitFor();
        await expectNoOverflow(page, "mobile home initial");
        await expectComposerReady("mobile home");

        // Open sidebar drawer -> switch into Mobile Heavy (60+ msgs + 50-step trace).
        await openDrawer();
        await page.locator(".sidebar").getByText("Mobile Heavy", { exact: true }).click();
        await page.locator(".sidebar-overlay").waitFor({ state: "detached" });
        const heavyRow = messages.locator("#msg-hist-heavy-trace");
        await heavyRow.waitFor();
        await expectMountedRowsBounded(page, "mobile heavy initial");
        await expectNoOverflow(page, "mobile heavy initial");

        // Scroll up -> Jump-to-latest capsule appears without occluding composer or Send button.
        await messages.evaluate((el) => {
          el.scrollTop = Math.max(0, el.scrollTop - el.clientHeight * 1.5);
        });
        await settle(page);
        const jumpLatest = page.getByRole("button", { name: "Jump to latest", exact: true });
        await expectHittable(jumpLatest, "mobile jump-to-latest");
        await expectComposerReady("mobile while jump-latest visible");
        await expectNoOverflow(page, "mobile scrolled up");

        await jumpLatest.click();
        await expect
          .poll(() =>
            messages.evaluate((el) =>
              Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight),
            ),
          )
          .toBeLessThanOrEqual(4);
        await heavyRow.waitFor();

        // Expand/collapse 50-step trace (<= 3px), toggle drawer via backdrop (<= 3px),
        // then inspect lazy 20KB tool output + footer collapse.
        const { headerToggle, collapsed: afterTrace } = await verifyTraceHeaderRoundTrip(
          page,
          heavyRow,
        );
        await openDrawer();
        await expectNoOverflow(page, "mobile drawer open");
        await page.locator(".sidebar-overlay").click({ position: { x: 375, y: 400 } });
        await page.locator(".sidebar-overlay").waitFor({ state: "detached" });
        await settle(page);
        const afterDrawer = await stableGeometry(page, "#msg-hist-heavy-trace");
        expect(Math.abs(afterDrawer.anchor - afterTrace.anchor)).toBeLessThanOrEqual(3);

        await verifyLazyTraceOutputAndFooterCollapse(
          page,
          heavyRow,
          headerToggle,
          heavyOutputBody,
          "mobile heavy trace",
        );
        await expectNoOverflow(page, "mobile heavy trace collapsed");

        // Quote a message and send via the hittable mobile Send button.
        await messages.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        await settle(page);
        const quoteRow = messages.locator("#msg-hist-quote-target");
        await quoteRow.waitFor();
        await quoteRow.getByRole("button", { name: "Quote this message" }).click();
        await page.locator(".quote-bar").waitFor();
        await expectNoOverflow(page, "mobile quote bar open");
        await expectHittable(composer, "mobile composer with quote");
        await composer.fill(basic.prompt);
        await expectHittable(sendBtn, "mobile send with quote text");
        await sendBtn.click();
        await messages.locator(".message-user .forward-ref").waitFor();
        await basic.playQuoted(player!, QUOTE_TARGET_TEXT);
        await expectNoOverflow(page, "mobile after quote send");

        // Open & close Files, Changes (Diff), and Board sheets from the mobile header rail.
        const rail = page.locator(".header-rail");
        for (const sheet of [
          { name: "Files", close: "Close Files", content: undefined },
          { name: "Changes", close: "Close Changes", content: "sample.ts" },
        ]) {
          await rail.getByRole("button", { name: sheet.name, exact: true }).click();
          const panel = page.getByRole("complementary", { name: sheet.name, exact: true });
          await panel.waitFor();
          if (sheet.content) await panel.getByText(sheet.content).waitFor();
          await expectNoOverflow(page, `mobile ${sheet.name} sheet`);
          await panel.getByRole("button", { name: sheet.close, exact: true }).click();
          await panel.waitFor({ state: "detached" });
          await expectComposerReady(`mobile after ${sheet.name} close`);
        }

        await rail.getByRole("button", { name: "Objectives of Mobile Suite" }).click();
        const boardDialog = page.getByRole("dialog");
        await boardDialog.getByText("Mobile Flow Verification").waitFor();
        await expectNoOverflow(page, "mobile Board sheet");
        await boardDialog.getByRole("button", { name: "Close", exact: true }).click();
        await boardDialog.waitFor({ state: "detached" });
        await expectComposerReady("mobile after Board close");

        // Switch back to Mobile Home via the sidebar drawer.
        await openDrawer();
        await page
          .locator(".sidebar .ws-group-project .ws-group-label", { hasText: "Mobile Suite" })
          .click();
        await page.locator(".sidebar-overlay").waitFor({ state: "detached" });
        await messages.getByText("Mobile home anchor message.", { exact: true }).waitFor();
        expect(await messages.innerText()).not.toContain("Heavy diagnostic complete");
        await expectNoOverflow(page, "mobile back home");
        await expectComposerReady("mobile home final");
      },
      { viewport: { width: 390, height: 844 }, hasTouch: true },
    );
  } finally {
    player?.close();
  }
}, 60_000);
