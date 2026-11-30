import { expect, it } from "vitest";
import { readNote, writeNote } from "../../src/project/notes";
import { ProjectStore } from "../../src/project/store";
import { loadAll } from "../../src/workspace/state";
import { runDemoJourney } from "./demo-journey-harness";

const options = { viewport: { width: 1280, height: 800 }, timeout: 10_000 };

it("reopens a note edited on disk without losing the conversation", async () => {
  await runDemoJourney("yaat-board-", options, async (page, { origin, dir, seed }) => {
    await page.goto(`${origin}/#chat-anchor`);
    await page.getByRole("button", { name: "Objectives of agent-team" }).click();
    const board = page.getByRole("dialog");
    await board.getByRole("button", { name: "Notes" }).click();
    const note = board.getByRole("treeitem", { name: "mobile-spec.md" });
    await note.click();
    await board.getByRole("heading", { name: "Mobile Panels Spec" }).waitFor();
    const notes = new ProjectStore(dir).notesDir(seed.projectId);
    const original = readNote(notes, "mobile-spec");
    const marker = "Updated on disk while the board was open.";
    writeNote(notes, "mobile-spec", `${original.content}\n${marker}\n`, original.version);
    await board.getByRole("button", { name: "Close the file" }).click();
    await note.click();
    await board.getByText(marker, { exact: true }).waitFor();
    await board.getByRole("button", { name: "Close", exact: true }).click();
    await page.locator(".messages", { hasText: "分成两件事" }).waitFor();
    expect(page.url()).toBe(`${origin}/#chat-anchor`);
  });
}, 45_000);

it("restores an archived session and requires confirmation to delete it", async () => {
  await runDemoJourney("yaat-archive-", options, async (page, { origin, dir, seed }) => {
    await page.goto(origin);
    const group = page.locator(".ws-group:has(> .ws-group-project)", { hasText: "agent-team" });
    await group.locator(".ws-archive-toggle").click();
    await group.locator(".task-item-archived", { hasText: "file routes" }).click();
    await page.getByRole("button", { name: "Restore", exact: true }).click();
    const routes = group.locator(".task-item", { hasText: "file routes" });
    const remove = async () => {
      await routes.hover();
      await routes.getByTitle("Delete session", { exact: true }).click();
    };
    const dialog = page.getByRole("dialog", { name: "Delete file routes?" });
    await remove();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await remove();
    await dialog.getByRole("button", { name: "Delete session", exact: true }).click();
    await routes.waitFor({ state: "hidden" });
    await expect
      .poll(() => loadAll(dir).some((ws) => ws.id === seed.workspaces.routes))
      .toBe(false);
  });
}, 45_000);
