import { appendFileSync } from "node:fs";
import { MemoryStore } from "../../src/memory/store";
import { commitImport } from "../../src/memory/importer";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LocalHost } from "../../src/session/host";
import { FakeSession } from "../unit/fakes";
import { historyMessage } from "../unit/helpers/history";
import { pilotBrowser, sandboxAgent } from "./pilot-browser";

it("recalls the authored note without learning the highlighted reply", async () => {
  await pilotBrowser(
    (root) => {
      appendFileSync(join(root, "config.toml"), "\n[memory]\nenabled = true\n");
      vi.stubEnv("YAAT_MEMORY_EXTRACT_MODEL", undefined);
      vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation(
        (_id, state) => new FakeSession(state.config),
      );
      const cwd = join(root, "workspace");
      return [
        {
          id: "chat",
          name: "Memory",
          project: "repo",
          hostId: "local",
          cwd,
          createdAt: 1,
          agents: [sandboxAgent(root, cwd)],
          messages: [
            historyMessage("reply", "Remember that I prefer red.", 1, { agentId: "pilot-agent" }),
          ],
        },
      ];
    },
    async (page, server) => {
      const ws = server["registry"].root("chat")!;
      const memory = server["memory"]!;
      await page.getByRole("button", { name: "Selection mode" }).click();
      await page.getByRole("button", { name: "Type a note" }).waitFor();
      const excerpt = page.getByText("Remember that I prefer red.", { exact: true }).first();
      const rect = await excerpt.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect().toJSON() as {
          x: number;
          y: number;
          width: number;
          height: number;
        };
      });
      const y = rect.y + rect.height / 2;
      await page.mouse.move(rect.x + 1, y);
      await page.mouse.down();
      await page.mouse.move(rect.x + rect.width - 1, y, { steps: 12 });
      await page.mouse.up();
      await page.getByRole("button", { name: "Review selections (1)" }).waitFor();
      await page.getByRole("button", { name: "Type a note" }).click();
      await page.getByPlaceholder("Add a note…").fill("Remember that I prefer blue.");
      await page.locator(".pick-btn-send").click();
      await vi.waitFor(() =>
        expect(memory.listCards().cards).toMatchObject([
          { content: "I prefer blue.", sourceTz: "Asia/Shanghai" },
        ]),
      );
      const submission = ws.messages.find((m) => m.kind === "user")!;
      expect(submission.content).toContain("prefer red");
      expect(memory.store.getWatermark("extract:chat")).toBe(submission.id);
      const session = ws.agents.get("pilot-agent")!.session as FakeSession;
      // The Pi bridge asks for a projection, not a search for its assembled prompt.
      const recall = () =>
        session.panelTools!.memory!(
          {
            kind: "plan",
            compacted: false,
            availableTokens: 2000,
          },
          "pilot-agent",
        );
      const plan = await recall();
      expect(plan?.tail).toContain("I prefer blue.");
      await session.panelTools!.memory!(
        {
          kind: "metrics",
          traceId: plan!.traceId,
          injected: true,
          requestBytes: null,
          stablePrefixBytes: null,
          cacheRead: null,
          uncachedInput: null,
        },
        "pilot-agent",
      );
      await page.getByRole("button", { name: "Memory", exact: true }).last().click();
      const section = page.getByRole("region", { name: "Session memory" });
      await section.getByRole("button", { name: "Session Memory" }).click();
      await section.getByRole("button", { name: /Injected/ }).waitFor({ state: "hidden" });
      await section.getByRole("button", { name: "Session Memory" }).click();
      await section.getByText("Injected").click();
      await section.getByRole("button", { name: "Session Block" }).click();
      await section.getByRole("button", { name: "Blocked in session 1" }).waitFor();
      expect(memory.listCards().cards[0]).toMatchObject({ status: "active", version: 1 });
      const nextPlan = await recall();
      expect(nextPlan?.tail).toBe("");
      await section.getByRole("button", { name: "Unblock" }).click();
      await section.getByRole("button", { name: "Edit", exact: true }).click();
      await section.getByLabel("Edit library memory").fill("I prefer green.");
      await section.getByRole("button", { name: "Save edit" }).click();
      await section.getByText(/Saved v2/).waitFor();
      expect(memory.listCards().cards[0]).toMatchObject({
        content: "I prefer green.",
        version: 2,
        protected: true,
        alwaysOnCore: false,
      });
      expect(await section.getByRole("textbox").count()).toBe(0);
      await section.getByText("Quick Correction").click();
      await section.getByLabel(/Add a protected behavior/).fill("Use concise reviews.");
      await section.getByRole("button", { name: "Save correction" }).click();
      await section.getByText("Added to library").waitFor();
      const corrected = memory.listCards({ q: "concise" }).cards[0];
      expect(corrected).toMatchObject({ protected: true, alwaysOnCore: false });
      session.isRunning = false;
      const composer = page.locator("textarea.chat-input");
      await composer.fill("concise reviews");
      await composer.press("Enter");
      await vi.waitFor(() => expect(session.sent.at(-1)).toBe("concise reviews"));
      const last = await recall();
      expect(last?.tail).toContain(corrected.content);
      await session.panelTools!.memory!(
        {
          kind: "metrics",
          traceId: last!.traceId,
          injected: true,
          requestBytes: null,
          stablePrefixBytes: null,
          cacheRead: null,
          uncachedInput: null,
        },
        "pilot-agent",
      );
      await section.getByText("Revoked").waitFor();
      const latest = section.locator(".mem-trace-turn").first();
      await latest.getByText("Injected").first().click();
      await latest.getByRole("button", { name: "Mark Superseded" }).click();
      await vi.waitFor(() => expect(memory.store.getCard(corrected.id)?.status).toBe("superseded"));
    },
    { timezoneId: "Asia/Shanghai" },
  );
});

it("previews and applies the original archive's inferred project restrictions separately", async () => {
  const row = { id: "scope", content: "Use short summaries." };
  await pilotBrowser(
    (root) => {
      appendFileSync(join(root, "config.toml"), "\n[memory]\nenabled = true\n");
      const cwd = join(root, "workspace");
      const old = new MemoryStore(root);
      try {
        commitImport(old, { content: JSON.stringify([{ ...row, project_scope: "Notes" }]) });
        old.db.exec("ALTER TABLE memories DROP COLUMN scope_unverified");
      } finally {
        old.close();
      }
      return [
        {
          id: "chat",
          name: "Archive",
          project: "repo",
          hostId: "local",
          cwd,
          createdAt: 1,
          agents: [sandboxAgent(root, cwd)],
          messages: [],
        },
      ];
    },
    async (page, server) => {
      const memory = server["memory"]!;
      await page.getByRole("button", { name: "Memory", exact: true }).last().click();
      await page.getByRole("button", { name: "Import", exact: true }).click();
      const chooser = page.waitForEvent("filechooser");
      await page.getByLabel("Choose file…").click();
      await (
        await chooser
      ).setFiles({
        name: "notes.json",
        mimeType: "application/json",
        buffer: Buffer.from(
          JSON.stringify([{ id: "local", track: "fact", content: "Blue desk." }]),
        ),
      });
      await page.getByRole("button", { name: "Dry-run preview" }).click();
      await page.getByRole("button", { name: "Import cards" }).waitFor();
      expect(memory.store.getCard("local")).toBeNull();
      await page.getByRole("button", { name: "Paste or options" }).click();
      await page
        .getByLabel("Paste payload")
        .fill(JSON.stringify([{ ...row, project_guess: "Notes" }]));
      expect(await page.getByRole("button", { name: "Import cards" }).count()).toBe(0);
      await page.getByRole("button", { name: "Dry-run preview" }).click();
      const release = page.getByRole("checkbox", { name: /remove inferred project restrictions/ });
      await release.waitFor();
      expect(await release.isChecked()).toBe(false);
      await release.click();
      await page.getByText(/Removing matching project restrictions/).waitFor();
      expect(memory.store.getCard("scope")?.projectScope).toBe("Notes");
      await page.getByRole("button", { name: "Import cards" }).click();
      await page.getByText("Import Complete").waitFor();
      expect(memory.store.getCard("scope")?.projectScope).toBeNull();
      expect(memory.store.getCard("local")).toBeNull();
      await page.getByRole("button", { name: "Cards", exact: true }).click();
      const card = page.locator(".mem-card-wrap").filter({ hasText: row.content });
      await card.hover();
      await card.getByRole("button", { name: "Core card" }).click();
      await card.getByRole("button", { name: "Core card", pressed: true }).waitFor();
      await card.getByRole("button", { name: "Protect card" }).click();
      await card.getByRole("button", { name: "Protect card", pressed: true }).waitFor();
      expect(memory.store.getCard("scope")).toMatchObject({ alwaysOnCore: true, protected: true });
      const library = page.getByRole("region", { name: "Global Memory Library" });
      await card.getByRole("button", { name: "Edit card" }).click();
      await library.getByRole("textbox", { name: /Project ID/ }).fill("repo");
      await library.getByRole("button", { name: "Save", exact: true }).click();
      await card.locator(".mem-card-row").getByText("Project: repo").waitFor();
      expect(memory.store.getCard("scope")?.projectScope).toBe("repo");
      await library.getByRole("button", { name: "Sandbox" }).click();
      await library.getByRole("button", { name: "Local preview" }).click();
      await library.getByText("Zero writes").waitFor();
      await library.getByRole("button", { name: "Settings" }).click();
      const shared = library.getByRole("group", { name: "Shared connection", exact: true });
      await shared.getByLabel("Endpoint Base URL").fill("http://127.0.0.1/v1");
      await library.getByRole("button", { name: "Sandbox" }).click();
      await library.getByText("Zero writes").waitFor();
      await library.getByRole("button", { name: "Settings" }).click();
      expect(await shared.getByLabel("Endpoint Base URL").inputValue()).toBe("http://127.0.0.1/v1");
      const sleepRefresh = () =>
        page.waitForResponse((res) => res.url().endsWith("/api/memory/sleep/status"));
      await Promise.all([
        sleepRefresh(),
        library.getByRole("button", { name: "Save settings" }).click(),
      ]);
      await library.getByText("Settings saved.").waitFor();
      expect(memory.getSettings().settings.shared.baseUrl).toBe("http://127.0.0.1/v1");
      // Exercise a second client updating settings, not a simulated event.
      await Promise.all([
        sleepRefresh(),
        memory.updateSettings({ shared: { baseUrl: "http://127.0.0.1/v1" } }),
      ]);
      expect(await library.getByText("Settings saved.").isVisible()).toBe(true);
      await library.getByRole("button", { name: "Sandbox" }).click();
      await library.getByRole("button", { name: "Local preview" }).click();
      await library.getByText("Zero writes").waitFor();
      await memory.updateSettings({ embedderMode: "fts-only" });
      await library.getByText("Zero writes").waitFor({ state: "detached" });
      expect(memory.store.getCard("scope")?.status).toBe("active");
      await library.getByRole("button", { name: "Cards", exact: true }).click();
      await card.getByRole("button", { name: /Use short summaries/ }).click();
      const detailDelete = library.getByRole("button", { name: "Delete permanently" });
      await detailDelete.click();
      const dialog = page.getByRole("dialog", { name: "Delete memory card permanently?" });
      expect(
        await dialog
          .getByRole("button", { name: "Cancel" })
          .evaluate((el) => el === document.activeElement),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      expect(await detailDelete.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(memory.store.getCard("scope")?.status).toBe("active");

      await card.getByRole("button", { name: "Archive", exact: true }).click();
      await vi.waitFor(() => expect(memory.store.getCard("scope")?.status).toBe("archived"));
      const drawerToggle = library.getByRole("button", {
        name: "Archive",
        expanded: false,
        exact: true,
      });
      await drawerToggle.click();
      const drawer = library.getByRole("region", { name: "Inactive cards" });
      await drawer.getByRole("button", { name: "Delete permanently" }).click();
      await dialog.getByRole("button", { name: "Delete permanently" }).click();
      await drawer.getByText("No archived cards.").waitFor();
      expect(memory.store.getCard("scope")).toBeNull();
      expect(
        await library
          .getByRole("button", { name: "Archive", expanded: true, exact: true })
          .evaluate((el) => el === document.activeElement),
      ).toBe(true);
    },
  );
});

it("shows acknowledged version changes and session blocks on an owned Codex thread", async () => {
  await pilotBrowser(
    (root) => {
      appendFileSync(join(root, "config.toml"), "\n[memory]\nenabled = true\n");
      const cwd = join(root, "workspace");
      const agent = sandboxAgent(root, cwd);
      agent.model = "gpt-5.4";
      agent.session.config = { backend: "codex", model: agent.model, cwd };
      return [
        {
          id: "native",
          name: "Native",
          project: "repo",
          hostId: "local",
          cwd,
          createdAt: 1,
          agents: [agent],
          messages: [],
        },
      ];
    },
    async (page, server) => {
      const workspace = server["registry"].root("native")!;
      const service = server["memory"]!;
      const id = "pilot-agent";
      const { memory } = server["projects"].toolsFor(workspace, id);
      const card = service.createCard({
        track: "behavior",
        title: "Review policy",
        content: "Check the draft.",
        alwaysOnCore: true,
      });
      const epoch = "codex:owner";
      async function deliver() {
        const delta = await memory!(
          { kind: "plan", epoch, compacted: false, availableTokens: 4096 },
          id,
        );
        await memory!({ kind: "delivered", traceId: delta!.traceId, epoch, injected: true }, id);
      }
      await deliver();
      service.patchCard(card.id, { content: "Check references." });
      await deliver();
      await page.getByRole("button", { name: "Memory", exact: true }).last().click();
      const section = page.getByRole("region", { name: "Session memory" });
      await section.getByRole("button", { name: /Updated.*Review policy.*Replaces v1/ }).click();
      await section
        .locator(".mem-trace-turn")
        .first()
        .getByText("Check references.", { exact: true })
        .waitFor();
      await section.getByRole("button", { name: "Session Block" }).click();
      await section.getByRole("button", { name: "Blocked in session 1" }).waitFor();
      await deliver();
      await section
        .getByRole("button", { name: /Revoked.*Review policy.*Blocked in this session/ })
        .waitFor();
    },
  );
});
