import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { type AnonCorpus } from "../../../scripts/export-anon-corpus";
import { TRACE_MAX_BYTES, TRACE_MAX_EVENTS } from "../../../shared/subagent-trace";
import { ProjectStore } from "../../src/project/store";
import { PiRpcClient } from "../../src/session/pi-rpc";
import type { Message, WorkspaceState } from "../../src/workspace/workspace";
import { loadFixture, readRecording, recordingPath, replay } from "../snap/harness";
import { expectEquivalent, stableGeometry, transcriptState } from "./pilot-assertions";
import { pilotBrowser, refreshSession, sandboxAgent, selectSession } from "./pilot-browser";

it("keeps the reading anchor, width and child transcript stable across toggles, switches and reconnect", async () => {
  const corpus = JSON.parse(
    readFileSync(new URL("../corpus/anon-pilot.jsonl", import.meta.url), "utf8"),
  ) as AnonCorpus;
  const name = "pi-subagents-foreground";
  const fixture = await loadFixture("pi", name);
  const projected = await replay("pi", readRecording(recordingPath("pi", name)), fixture);
  // The tape projects through PiSession and Workspace first; the browser loads
  // that result through real persisted history and the production detail fetch.
  const reply = projected.messages.find((m) => m.events?.some((e) => e.kind === "subagent_start"))!;
  const child = reply.events!.find((e) => e.kind === "subagent_start")!.subagent!;
  const cached = corpus.workspaces.at(-1)!.messages[0] as unknown as Message;
  const switches = corpus.telemetry.filter(({ action }) => action === "workspace.switch");

  await pilotBrowser(
    (root) => {
      vi.spyOn(PiRpcClient, "spawn").mockImplementation(() => {
        throw new Error("Unexpected Pi start in archival replay");
      });
      const project = new ProjectStore(root);
      project.save({
        schemaVersion: 2,
        status: "active",
        id: "trace-pilot",
        name: "Trace pilot",
        root,
        createdAt: 1,
        lead: { hostId: "local", workspaceId: "pilot-0" },
        leadWorkspaceId: "pilot-0",
      });
      const directories = new Map<unknown, string>();
      return corpus.workspaces.map(({ metadata, messages }, i) => {
        if (!directories.has(metadata.cwd)) {
          const cwd = join(root, `树 worktree ${directories.size}`);
          mkdirSync(cwd);
          directories.set(metadata.cwd, cwd);
        }
        const cwd = directories.get(metadata.cwd)!;
        const agent = sandboxAgent(root, cwd, `pilot-agent-${i}`);
        const history =
          i === 0
            ? projected.messages
            : i === 1
              ? [
                  {
                    id: "switch-anchor",
                    kind: "user",
                    agentId: null,
                    status: "done",
                    timestamp: 2,
                    content: "Other pilot session",
                  } satisfies Message,
                ]
              : (messages as unknown as Message[]);
        return {
          ...(metadata as unknown as WorkspaceState),
          id: `pilot-${i}`,
          name: i === 0 ? "Trace reader" : i === 1 ? "Switch target" : `Archived ${i}`,
          project: "Trace pilot",
          hostId: "local",
          cwd,
          normalizedCwd: cwd,
          projectLink: { projectId: "trace-pilot", role: i === 0 ? "lead" : "worker" },
          agents: [agent],
          messages: history.map((message) => ({
            ...message,
            agentId: message.agentId ? agent.id : null,
          })),
        };
      });
    },
    async (page, server) => {
      const messages = page.locator(".messages");
      const replyRow = messages.locator(`#msg-${reply.id}`);
      const cards = replyRow.locator(".subagent-item");
      const card = cards.first();
      const openTrace = card.getByRole("button", { name: /^Expand subagent:/ });
      const details = card.locator(":scope > .subagent-details");
      const closeTrace = details.getByRole("button", { name: "Collapse subagent", exact: true });
      const result = details
        .locator(".subagent-summary")
        .getByText(child.summary!, { exact: true });
      await openTrace.waitFor();
      await page.evaluate("document.fonts.ready.then(() => undefined)");
      const collapsed = await transcriptState(page);
      expect(
        collapsed.rows.flatMap(({ subagents }) => subagents).map(({ status }) => status),
      ).toEqual(["subagent-item subagent-completed", "subagent-item subagent-completed"]);
      const geometry = () => stableGeometry(page, `#msg-${reply.id} .subagent-item`);
      const baseline = await geometry();
      const nodes = () => messages.locator("*").count();
      const collapsedCeiling = await nodes();
      const showTrace = async () => {
        await openTrace.click();
        await result.waitFor();
        expect(await geometry()).toEqual(baseline);
        const window = details.locator(".subagent-trace-page");
        for (const [attribute, limit] of [
          ["entries", TRACE_MAX_EVENTS],
          ["bytes", TRACE_MAX_BYTES],
        ] as const) {
          const count = await window.getAttribute(`data-trace-${attribute}`);
          expect(count).toMatch(/^\d+$/);
          expect(Number(count)).toBeLessThanOrEqual(limit);
        }
        expect(await details.locator("*").count()).toBeLessThanOrEqual(TRACE_MAX_EVENTS * 7 + 32);
        return details.innerText();
      };
      const wasStored = () =>
        server["workspaces"]
          .get("pilot-0")!
          .getMessages()
          .find((m) => m.id === reply.id)!.events;
      const stored = structuredClone(wasStored());

      const detailText = await showTrace();
      for (const _ of switches.slice(0, 2)) {
        await closeTrace.click();
        await details.waitFor({ state: "detached" });
        expect(await geometry()).toEqual(baseline);
        expect(await nodes()).toBeLessThanOrEqual(collapsedCeiling);
        if (
          !(await page.locator(".sidebar").getByText("Switch target", { exact: true }).isVisible())
        )
          await page.locator(".ws-idle-toggle[aria-expanded=false]").click();
        await selectSession(page, "Switch target");
        await messages.getByText("Other pilot session", { exact: true }).waitFor();
        expect(await messages.locator(".subagent-item").count()).toBe(0);
        await page.locator(".ws-group-project").getByText("Trace pilot", { exact: true }).click();
        await expectEquivalent(page, collapsed);
        expect(await showTrace()).toBe(detailText);
      }

      const reconnect = page.waitForEvent("websocket");
      for (const socket of server["wss"].clients) socket.close(1000, "Pilot reconnect");
      const socket = await reconnect;
      await socket.waitForEvent("framereceived", {
        predicate: ({ payload }) => {
          const frame = JSON.parse(payload.toString()) as { type: string; workspaceId?: string };
          return frame.type === "workspace_messages" && frame.workspaceId === "pilot-0";
        },
        timeout: 6_000,
      });
      await expectEquivalent(page, collapsed);
      await result.waitFor();
      expect(await details.innerText()).toBe(detailText);
      expect(await geometry()).toEqual(baseline);
      await refreshSession(page, () => openTrace.waitFor());
      await expectEquivalent(page, collapsed);
      expect(await details.count()).toBe(0);
      await page.evaluate("document.fonts.ready.then(() => undefined)");
      expect(await showTrace()).toBe(detailText);
      await closeTrace.click();
      expect(wasStored()).toEqual(stored);

      await page.locator(".ws-archive-toggle").click();
      const archives = page.locator(".task-item-archived");
      expect(await archives.count()).toBe(3);
      expect(
        new Set(await archives.evaluateAll((rows) => rows.map((row) => row.getAttribute("title"))))
          .size,
      ).toBe(3);
      await selectSession(page, "Archived 4");
      const archived = page.locator(".messages .message-agent");
      await archived.filter({ has: page.locator(".subagent-item") }).waitFor();
      const persisted = server["workspaces"].get("pilot-4")!.getMessages();
      expect(persisted).toHaveLength(1);
      expect(persisted[0].events?.map(({ kind }) => kind)).toEqual(
        cached.events?.map(({ kind }) => kind),
      );
    },
  );
}, 45_000);
