import { randomUUID } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TelemetryBatch } from "../../../shared/telemetry";
import { yaatLayout } from "../../src/storage/layout";
import type { TelemetryStore } from "../../src/storage/telemetry";
import { setContextWorkerTestConfig } from "../../src/usage/context-service";
import { saveWorkspace } from "../../src/workspace/state";
import type { WorkspaceState } from "../../src/workspace/types";
import { piFrames } from "../snap/pi-wire";
import { runDemoJourney, startDemoFixture, type DemoFixture } from "./demo-journey-harness";

const options = { viewport: { width: 1280, height: 800 }, timeout: 10_000 };
const configure = (enabled: boolean) => (dir: string) =>
  appendFileSync(join(dir, "config.toml"), `\n[telemetry]\nenabled = ${enabled}\n`);
const summary = async (origin: string) =>
  (await (await fetch(`${origin}/api/telemetry/summary`)).json()) as ReturnType<
    TelemetryStore["summary"]
  >;

function seedContextHistory(dir: string, workspaceId: string) {
  const layout = yaatLayout(dir);
  const workspace = JSON.parse(
    readFileSync(layout.workspaceMetadataFile(workspaceId), "utf8"),
  ) as WorkspaceState;
  const agent = workspace.agents[0];
  const session = SessionManager.create(workspace.cwd, layout.piSessionDir(agent.id));
  const messages = piFrames("tools-bash-edit")
    .filter((frame) => frame.type === "message_end" && frame.message)
    .map((frame) => frame.message as Parameters<SessionManager["appendMessage"]>[0]);
  const assistant = messages.find((message) => message.role === "assistant");
  if (!assistant) throw new Error("Pi recording has no assistant message");
  // Thirteen recorded five-step turns cross the default sixty-step page boundary.
  for (let turn = 0; turn < 13; turn++) {
    for (const message of messages) session.appendMessage(message);
  }
  agent.model = `${assistant.provider}/${assistant.model}`;
  agent.session.config = { ...agent.session.config, backend: "pi", model: agent.model };
  agent.session.sessionId = session.getSessionId();
  agent.session.sessionFile = session.getSessionFile()!;
  saveWorkspace(dir, workspace);
}

async function openLeadCard(page: Page) {
  await page.getByRole("button", { name: "Agents and sessions" }).click();
  const lead = page
    .getByRole("complementary", { name: "Agents" })
    .getByRole("region", { name: "agent-team · lead" });
  await lead.waitFor();
  const unfold = lead.getByRole("button", { name: /^Unfold / });
  if (await unfold.isVisible()) await unfold.click();
  return lead;
}

async function runClearContextFlow(page: Page, origin: string) {
  await page.goto(origin);
  const lead = await openLeadCard(page);
  const actions = lead.getByRole("button", { name: /^Actions for / }).first();
  const open = async () => {
    await actions.click();
    await page.getByRole("button", { name: /Clear .*'s context/ }).click();
  };
  const dialog = page.getByRole("dialog", { name: /Clear .*'s context\?/ });
  await open();
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await actions.and(page.locator(":focus")).waitFor();
  await open();
  await dialog.getByRole("button", { name: "Clear context", exact: true }).press("Enter");
  await open();
  await dialog.waitFor();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await page.goto("about:blank");
}

// The enabled tests share one seeded server with isolated BrowserContexts.
// The clear_context test runs last because it mutates lead context.
describe("telemetry enabled", () => {
  let fixture: DemoFixture;

  beforeAll(async () => {
    fixture = await startDemoFixture("yaat-telemetry-", (dir, seed) => {
      configure(true)(dir);
      seedContextHistory(dir, seed.workspaces.past);
    });
  }, 60_000);

  afterAll(async () => {
    await fixture?.close();
  });

  it("posts semantic file-link and workspace actions without sending destinations", async () => {
    await fixture.withPage(options, async (page) => {
      const { origin, seed } = fixture;
      const batches: TelemetryBatch[] = [];
      page.on("request", (request) => {
        if (request.url() === `${origin}/api/telemetry` && request.method() === "POST")
          batches.push(request.postDataJSON() as TelemetryBatch);
      });
      await page.goto(origin);
      await page.locator(".messages", { hasText: "分成两件事" }).waitFor();
      await page.locator(".ws-archive-toggle").click();
      await page.locator(".task-item-archived", { hasText: "parser crash" }).click();
      await page.locator(".messages .file-ref", { hasText: seed.fileLinks[0].label }).click();
      await page.locator(".files-panel .code-view").waitFor();
      await page.getByRole("button", { name: "Close Files", exact: true }).click();
      await expect
        .poll(() => batches.flatMap((b) => b.events).some((e) => e.action === "panel.close"), {
          timeout: 10000,
        })
        .toBe(true);
      await page.goto("about:blank");

      const actions = [
        "sidebar.archive_toggle",
        "workspace.sidebar_switch",
        "chat.file_link",
        "panel.close",
      ];
      await expect
        .poll(async () => (await summary(origin)).recentChains[0]?.map((row) => row.action), {
          timeout: 10_000,
        })
        .toEqual(actions);
      const report = await summary(origin);
      expect(report.counts.filter((row) => actions.includes(String(row.action)))).toEqual(
        [...actions]
          .sort()
          .map((action) => ({ action, layout: "wide", outcome: "trigger", count: 1 })),
      );
      expect(batches.flatMap(({ events }) => events.map(({ action }) => action))).toEqual(actions);
      for (const batch of batches) {
        expect(Object.keys(batch).sort()).toEqual(["events", "tab_run_id"]);
        for (const event of batch.events)
          expect(Object.keys(event).sort()).toEqual(["action", "layout", "outcome", "ts"]);
      }
    });
  }, 60_000);

  it("persists timeline, pagination, and raw viewer actions from recorded Pi history", async () => {
    // The journey runs the server from source, with its real context reader inline.
    setContextWorkerTestConfig({ allowInline: true });
    try {
      await fixture.withPage(options, async (page) => {
        const { origin } = fixture;
        await page.goto(origin);
        await page.locator(".ws-archive-toggle").click();
        await page.locator(".task-item-archived", { hasText: "parser crash" }).click();
        await page.getByRole("button", { name: "Session context", exact: true }).click();
        const panel = page.getByRole("complementary", { name: "Session context" });
        const loadOlder = panel.getByRole("button", { name: "← Load older (5)" });
        await loadOlder.click();
        await panel.getByRole("button", { name: /Load older|Loading…/ }).waitFor({
          state: "detached",
        });

        await panel
          .getByRole("region", { name: "Context timeline" })
          .and(panel.locator('[tabindex="0"]'))
          .press("ArrowLeft");
        await panel.locator(".ctx-sd-title", { hasText: /Step 64$/ }).waitFor();
        await panel.getByRole("button", { name: /^User & Injected/ }).click();
        await panel
          .locator(".ctx-acc-group", { hasText: "User & Injected" })
          .locator(".ctx-item-btn")
          .first()
          .click();
        await panel.getByRole("button", { name: "Open raw viewer" }).click();
        await panel.locator(".ctx-raw-view .ctx-code-box").waitFor();
        await page.goto("about:blank");

        const actions = ["context.load_older", "context.step_select", "context.raw_view"];
        await expect
          .poll(async () =>
            (await summary(origin)).recentChains[0]?.flatMap(({ action, outcome }) =>
              actions.includes(String(action)) ? [[action, outcome]] : [],
            ),
          )
          .toEqual(actions.map((action) => [action, "trigger"]));
      });
    } finally {
      setContextWorkerTestConfig(null);
    }
  }, 60_000);

  it("records portal form decisions and ignores passive dismissal on page exit", async () => {
    await fixture.withPage(options, async (page) => {
      const { origin } = fixture;
      const writes: string[] = [];
      await page.routeWebSocket(`ws://${new URL(origin).host}/`, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((raw) => {
          const { type, root, name } = JSON.parse(String(raw)) as {
            type: string;
            root?: string | null;
            name?: string;
          };
          if (type === "create_project")
            expect({ name, root }).toEqual({ name: "private", root: null });
          if (["create_workspace", "create_project", "add_agent"].includes(type)) writes.push(type);
          else server.send(raw);
        });
        server.onMessage((raw) => {
          const msg = JSON.parse(String(raw)) as { type: string; models: unknown };
          if (msg.type === "init")
            msg.models = [{ id: "test/model", label: "Test", backend: "pi" }];
          socket.send(msg.type === "init" ? JSON.stringify(msg) : raw);
        });
      });
      await page.goto(origin);
      const lead = await openLeadCard(page);
      const kinds = ["session", "project", "agent"];
      for (const kind of kinds) {
        const opener =
          kind === "agent"
            ? lead.getByRole("button", { name: "+ Agent" })
            : page.getByTitle(`New ${kind}`, { exact: true });
        await opener.click();
        const dialog = page.getByRole("dialog", { name: new RegExp(`${kind}$`, "i") });
        await dialog.waitFor();
        const confirm = dialog.locator('button[type="submit"]');
        if (kind === "project") {
          expect(await confirm.isDisabled()).toBe(true);
          await dialog.getByPlaceholder("Project name…").fill("private");
          await dialog.getByRole("checkbox").check();
        }
        await confirm.click();
        await opener.click();
        if (kind === "session") await dialog.getByRole("button", { name: "Cancel" }).click();
        else if (kind === "project") await page.keyboard.press("Escape");
        else {
          await dialog.waitFor();
          // Click the backdrop, even when the previous form is still fading out.
          await page.mouse.click(1, 1);
        }
        await dialog.waitFor({ state: "detached" });
      }
      expect(writes).toEqual(["create_workspace", "create_project", "add_agent"]);
      await page.getByTitle("New session", { exact: true }).click();
      await page.getByRole("dialog", { name: "New Session" }).waitFor();
      await page.goto("about:blank");
      await expect
        .poll(async () =>
          (await summary(origin)).recentChains
            .flat()
            .flatMap(({ action, outcome }) =>
              typeof action === "string" &&
              typeof outcome === "string" &&
              action.startsWith("dialog.add_")
                ? [`${action}/${outcome}`]
                : [],
            ),
        )
        .toEqual([
          ...kinds.flatMap((kind) =>
            ["open", "confirm", "open", "cancel"].map((outcome) => `dialog.add_${kind}/${outcome}`),
          ),
          "dialog.add_session/open",
        ]);
    });
  }, 60_000);

  it("reports only explicit confirmation outcomes (enabled=true)", async () => {
    await fixture.withPage(options, async (page) => {
      const { origin } = fixture;
      const action = "confirm.clear_context";
      await runClearContextFlow(page, origin);
      await expect
        .poll(async () =>
          (await summary(origin)).recentChains[0]?.map((row) => [row.action, row.outcome]),
        )
        .toEqual([
          ["panel.agents", "trigger"],
          [action, "open"],
          [action, "cancel"],
          [action, "open"],
          [action, "confirm"],
          [action, "open"],
        ]);
      const report = await summary(origin);
      expect(report.counts.filter((row) => row.action === action)).toEqual(
        [
          ["cancel", 1],
          ["confirm", 1],
          ["open", 3],
        ].map(([outcome, count]) => ({ action, layout: "wide", outcome, count })),
      );
      expect(report.transitions).toContainEqual(
        expect.objectContaining({
          from_action: "panel.agents",
          to_action: action,
          from_layout: "wide",
          to_layout: "wide",
        }),
      );
    });
  }, 60_000);
});

it("reports only explicit confirmation outcomes (enabled=false)", async () => {
  await runDemoJourney(
    "yaat-telemetry-off-",
    options,
    async (page, { origin, dir }) => {
      const endpoint = `${origin}/api/telemetry`;
      let posts = 0;
      page.on("request", (request) => {
        if (request.url() === endpoint) posts++;
      });
      await runClearContextFlow(page, origin);
      // pagehide flushes immediately when enabled; verify zero outbound posts and no DB file.
      expect(posts).toBe(0);
      expect(await summary(origin)).toMatchObject({ enabled: false, recentChains: [] });
      expect(
        readdirSync(join(dir, "state")).filter((name) => name.startsWith("telemetry.db")),
      ).toEqual([]);
    },
    configure(false),
  );
}, 60_000);

it("keeps drafts after login expires and saves debug snapshots only on explicit request", async () => {
  const password = randomUUID();
  await runDemoJourney(
    "yaat-expired-login-",
    {
      ...options,
      reducedMotion: "reduce",
      ignoreConsoleError: (message, origin) =>
        [origin + "/upload", origin + "/debug/snapshot"].includes(message.location().url) &&
        message
          .text()
          .startsWith("Failed to load resource: the server responded with a status of 401"),
    },
    async (page, { origin, dir }) => {
      const auth = async () => {
        const response = await page.request.post(origin + "/login", {
          form: { username: "reader", password },
          maxRedirects: 0,
        });
        expect(response.status()).toBe(302);
      };
      await auth();
      const url = origin + "/debug/snapshot";
      const posts: string[] = [];
      const sent: string[] = [];
      page.on("request", (req) => {
        if (req.url() === url) posts.push(req.postData()!);
      });
      page.on("websocket", (ws) =>
        ws.on("framesent", ({ payload }) => {
          const { type } = JSON.parse(String(payload)) as { type: string };
          if (type === "send_message") sent.push(type);
        }),
      );
      await page.goto(origin);
      const input = page.locator("textarea.chat-input");
      await input.fill("unsent text");
      const strip = page.getByRole("group", { name: "Debug tools" });
      const shortcut = "Alt+Shift+KeyS";
      await input.press("Control+" + shortcut);
      expect(posts).toHaveLength(0);
      await input.press(shortcut);
      await page.getByText(/^Snapshot saved: /).waitFor();
      expect(await strip.count()).toBe(0);
      expect(await input.evaluate((el) => el === document.activeElement)).toBe(true);
      const files = () =>
        readdirSync(yaatLayout(dir).debugDir).filter((file) => file.startsWith("snapshot-"));
      expect(files()).toHaveLength(1);
      const saved = readFileSync(join(yaatLayout(dir).debugDir, files()[0]), "utf8");
      expect(posts).toEqual([saved]);
      const snap = JSON.parse(saved) as {
        window: { innerWidth: number };
        elements: { selector: string; rect: { width: number } }[];
      };
      expect(snap.window.innerWidth).toBe(options.viewport.width);
      expect(snap.elements.find((e) => e.selector === ".sidebar")?.rect.width).toBe(
        Math.round((await page.locator(".sidebar").boundingBox())!.width * 10) / 10,
      );
      await page.getByRole("button", { name: "Debug tools" }).click();
      const capture = strip.getByRole("button", { name: "Capture debug snapshot" });
      await capture.waitFor();
      await page.context().clearCookies();
      // A shortcut and two clicks in one task share the same in-flight request.
      await capture.evaluate((el: HTMLElement) => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { altKey: true, shiftKey: true, code: "KeyS" }),
        );
        el.click();
        el.click();
      });
      await strip.getByText("Snapshot failed", { exact: true }).waitFor();
      await page
        .getByText("Snapshot failed: snapshot upload failed: 401", { exact: true })
        .waitFor();
      expect(posts).toHaveLength(2);
      expect(files()).toHaveLength(1);

      const bytes = Buffer.from("incomplete image");
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: "Selection mode" }).click({ button: "right" });
      await page.getByRole("button", { name: "Attach files", exact: true }).click();
      await (await chooser).setFiles({ name: "截图.webp", mimeType: "image/webp", buffer: bytes });
      const upload = page.waitForResponse(origin + "/upload");
      await input.press("Enter");
      const rejected = await upload;
      expect(rejected.status()).toBe(401);
      const headers = await rejected.request().allHeaders();
      expect(headers["content-type"]).toBe("image/webp");
      expect(headers["content-length"]).toBe(String(bytes.length));
      expect(headers["x-filename"]).toBe(encodeURIComponent("截图.webp"));
      await page
        .locator(".error-toast", { hasText: "Attachment upload failed: Upload failed: 401" })
        .waitFor();
      expect(await input.inputValue()).toBe("unsent text");
      expect(await page.locator(".image-preview-item").count()).toBe(1);
      expect(sent).toEqual([]);
      await auth();
      await capture.click();
      await strip.getByText("Snapshot saved", { exact: true }).waitFor();
      expect(files()).toHaveLength(2);
      expect(posts).toHaveLength(3);
    },
    (dir) =>
      appendFileSync(
        join(dir, "config.toml"),
        `\n[auth]\nusername="reader"\npassword="${password}"\nsession_secret="${randomUUID()}"\n`,
      ),
  );
}, 45000);
