import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import type { SeedDemoResult } from "../../../scripts/dev/seed-demo";
import { ProjectStore } from "../../src/project/store";
import { IssueStore } from "../../src/project/issues";
import { ObjectiveStore } from "../../src/project/objectives";
import { runDemoJourney } from "./demo-journey-harness";

import tape from "../corpus/board-navigation.json";
const tag = "cross-platform-".repeat(6);

function prepare(dir: string, { repo, projectId }: SeedDemoResult) {
  const projects = new ProjectStore(dir);
  const board = new ObjectiveStore(projects.objectivesDir(projectId));
  const notes = projects.notesDir(projectId);
  const modules = new IssueStore(projects.issuesDir(projectId));

  const original = {
    id: "F7",
    state: "open" as const,
    text: "Same root as b#1.",
    tags: [tag],
    objectives: [],
  };
  const template = { objectives: [], updatedAt: 1, groups: [] };
  modules.writeAll([
    {
      ...template,
      id: "one",
      title: "First",
      issues: [original, { ...original, id: "b#1", text: "Related issue", tags: [] }],
    },
    {
      ...template,
      id: "two",
      title: "Second",
      issues: [{ ...original, text: "Other copy", tags: [] }],
    },
  ]);
  const put = (base: string, name: string, text: string) => {
    const file = join(base, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  board.write({
    ...board.get("infra/deploy-preview")!,
    title: "Docs truth",
    context:
      "清单在 notes/release/docs-truth.md。代码见 src/server/a.cpp:12。不是 `" +
      repo.replaceAll("\\", "/") +
      "-old/a.cpp` 或 `../repro/b.cpp`。",
  });
  board.write({ ...board.get("ui/mobile-panels")!, title: "Other, see notes/ideas.md" });
  put(repo, "src/server/a.cpp", "\n".repeat(11) + "int b;\n");
  put(repo, "docs/cli/format.md", "# Repository CLI\n");
  put(notes, "rules/cli/format.md", "# CLI format\n");
  put(
    notes,
    "release/docs-truth.md",
    "# Docs truth\n\nSee [the ideas](../ideas.md) and cli/format.md.\n",
  );
  put(notes, "ideas.md", "# Ideas\n\nSee rules/cli.md and 04-12#1.\n");
  put(notes, "rules/cli.md", "# CLI rules\n\nSee [the engine](./engine.md).\n");
  put(notes, "rules/engine.md", "# Engine\n");
  put(repo, "webview/src/styles.css", "b\nc\n");
}

it("follows the recorded Board, Notes, Issues and Changes navigation through the server", async () => {
  await runDemoJourney(
    "yaat-board-nav-",
    {
      timeout: 8_000,
      viewport: { width: 1280, height: 850 },
      reducedMotion: "reduce",
      ignoreConsoleError(message, origin) {
        if (!message.location().url.startsWith(origin + "/api/file?")) return false;
        const path = new URL(message.location().url).searchParams.get("path");
        return (
          (path === "notes" && message.text().includes("403")) ||
          (path === "cli/format.md" && message.text().includes("404"))
        );
      },
    },
    async (page, { origin, seed }) => {
      await page.goto(origin + "/?ws=" + seed.workspaces.lead);
      // Reproduce the recorded read failure even on hosts where chmod cannot deny access.
      await page.route(
        (url) =>
          url.pathname === "/api/file" &&
          url.searchParams.get("project") === seed.projectId &&
          url.searchParams.get("path") === "notes",
        (route) =>
          route.fulfill({ status: tape.denied.status, json: { error: tape.denied.error } }),
        { times: 1 },
      );
      const play = async (part: keyof typeof tape.actions) => {
        for (const action of tape.actions[part]) {
          if (typeof action === "string") await page.locator(action).click();
          else if ("key" in action) await page.keyboard.press(action.key);
          else await page.getByRole("searchbox").fill(action.search);
        }
      };
      const board = page.locator(".board-page");
      const detail = board.locator(".bp-detail");
      const preview = board.locator(".bn-preview");
      const heading = (name: string) => board.getByRole("heading", { name, exact: true }).waitFor();
      await play("denied");
      await board.getByText("Permission denied", { exact: true }).waitFor();
      await play("dropped");
      const reason = "WSL works well; not worth two code paths.";
      const dropped = board.locator('[data-objective="infra/windows"]');
      expect(await dropped.locator(".bp-card-goal").count()).toBe(0);
      await dropped.getByText(reason).waitFor();
      expect(await detail.locator(".bp-reason").textContent()).toBe(reason);
      expect(await detail.locator(".bp-section-title").count()).toBe(0);

      await play("objective");
      await heading("Docs truth");
      expect(await detail.locator(".file-ref").allTextContents()).toEqual([
        "notes/release/docs-truth.md",
        "src/server/a.cpp:12",
      ]);
      expect(await detail.locator(".bp-ref").textContent()).toBe("Other, see notes/ideas.md");
      expect(await detail.locator(".bp-ref .file-ref").count()).toBe(0);
      await play("source");
      await preview.locator(".code-mark").waitFor();
      expect(await preview.textContent()).toContain("int b;");
      await board.getByRole("button", { name: "Notes", pressed: true }).waitFor();
      await play("ambiguous");
      const choices = preview.locator('[aria-label="Did you mean"]').getByRole("button");
      await choices.first().waitFor();
      expect(await choices.allTextContents()).toEqual([
        "docs/cli/format.md",
        "notes/rules/cli/format.md",
      ]);
      await play("choice");
      await heading("CLI format");
      await play("relative");
      await heading("Ideas");
      await play("returnToDetail");
      await heading("Docs truth");
      expect(await preview.count()).toBe(0);
      await play("back");
      await detail.waitFor({ state: "detached" });
      await board.waitFor();

      await play("suffix");
      await heading("CLI rules");
      await preview.locator(".bn-path").getByText("notes/rules/cli.md", { exact: true }).waitFor();
      const selected = board.locator(".bn-item.selected");
      expect(await selected.getAttribute("title")).toBe("notes/rules/cli.md");
      expect(
        await selected.evaluate((el) => (el as HTMLElement).style.getPropertyValue("--depth")),
      ).toBe("1");
      const engine = page.waitForResponse(
        origin +
          "/api/file?project=" +
          seed.projectId +
          "&path=" +
          encodeURIComponent("notes/rules/engine.md"),
      );
      await play("engine");
      expect((await engine).status()).toBe(200);
      await heading("Engine");
      await play("issue");
      await board.getByRole("button", { name: /^Issues/, pressed: true }).waitFor();
      await board.getByRole("complementary", { name: "Issue 04-12#1" }).waitFor();

      await play("search");
      expect(await board.getByRole("searchbox").inputValue()).toBe("F7");
      await play("duplicate");
      await board.getByRole("complementary", { name: "Issue F7" }).waitFor();
      expect(await board.locator(".bi-row .bp-id").allTextContents()).toEqual(["F7"]);
      expect(await board.locator(".bp-broken").textContent()).toContain("F7 is in one and two");
      expect(await board.locator(".bi-row .bi-tag").getAttribute("title")).toBe(tag);
      expect(await detail.locator(".bi-tag").getAttribute("title")).toBe(tag);
      await play("related");
      await board.getByRole("complementary", { name: "Issue b#1" }).waitFor();
      await play("filter");
      expect(await board.getByRole("searchbox").inputValue()).toBe("Related");
      await play("clear");
      expect(await board.getByRole("searchbox").inputValue()).toBe("");
      await detail.waitFor();
      await play("closeIssue");
      await detail.waitFor({ state: "detached" });
      await board.waitFor();
      await play("closeBoard");
      await board.waitFor({ state: "detached" });

      await play("diff");
      await page.locator(".diff-add").first().waitFor();
      expect(await page.locator(".diff-hunk").textContent()).toBe("@@ -1 +1,2 @@");
      expect(await page.locator(".diff-del .diff-code").textContent()).toBe("/* demo */");
      expect(await page.locator(".diff-add .diff-code").allTextContents()).toEqual(["b", "c"]);
      expect(
        await page
          .locator(".diff-row")
          .evaluateAll((rows) =>
            rows.map((row) =>
              [...row.querySelectorAll(".diff-num")].map((cell) => cell.textContent),
            ),
          ),
      ).toEqual([[], ["1", ""], ["", "1"], ["", "2"]]);
    },
    prepare,
  );
}, 45_000);
