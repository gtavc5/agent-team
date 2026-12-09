import type { ComponentProps } from "react";
import { act, fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilesPanel } from "../src/panels/FilesPanel";
import * as filesPanelLoader from "../src/panels/loadFilesPanel";
import { flushEffects } from "./helpers/appTestKit";
import { deferred } from "./helpers/deferred";
import { changesAt, diffFile, jsonReply, textFile } from "./helpers/fileFixtures";
import { message } from "./helpers/fixtures";
import {
  bootProjectApp,
  cliceProject,
  cliceSessions,
  frame,
  resetProjectApp,
  setupProjectApp,
} from "./helpers/projectApp";

type LoadedPanel = { default: typeof FilesPanel };

const NOW = Date.now();
const { lead, worker } = cliceSessions(NOW);

const panel = (title: "Files" | "Changes") =>
  document.querySelector<HTMLElement>(`.side-panel[aria-label="${title}"]`);

const rail = (label: "Files" | "Changes") =>
  document.querySelector<HTMLButtonElement>(`.side-rail [aria-label="${label}"]`)!;

function bootWithMessages(content: string) {
  const app = bootProjectApp([lead, worker], [cliceProject(NOW)], lead.id);
  app.history(lead.id, [message("m1", { content, timestamp: NOW })]);
  frame();
  return app;
}

describe("lazy Files / Changes panel loading", () => {
  let fetchMock: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>;

  beforeEach(() => {
    setupProjectApp();
    fetchMock = vi.fn((url: string) => {
      if (url.startsWith("api/diff/file?")) {
        const ws = new URLSearchParams(url.split("?")[1]).get("ws");
        return jsonReply(
          diffFile(
            ws === worker.id ? "src/worker-changed.ts" : "src/changed.ts",
            ws === worker.id ? "@@ -1 +1 @@\n-old-w\n+new-w\n" : "@@ -1 +1 @@\n-old\n+new\n",
          ),
        );
      }
      if (url.startsWith("api/diff?")) {
        const ws = new URLSearchParams(url.split("?")[1]).get("ws");
        return jsonReply(
          ws === worker.id
            ? changesAt(worker.cwd, [
                { path: "src/worker-changed.ts", status: "modified", added: 1, removed: 1 },
              ])
            : changesAt(lead.cwd, [
                { path: "src/changed.ts", status: "modified", added: 1, removed: 1 },
              ]),
        );
      }
      const query = new URLSearchParams(url.split("?")[1]);
      const ws = query.get("ws");
      const path = query.get("path") ?? ".";
      const base = ws === worker.id ? worker.cwd : lead.cwd;
      const fullPath = path.startsWith("/") ? path : `${base}/${path}`;
      return jsonReply(textFile(fullPath, `contents of ${path}\n`));
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    resetProjectApp();
  });

  const fileFetches = () =>
    fetchMock.mock.calls.map(([url]) => url).filter((url) => url.startsWith("api/file?"));
  const diffFetches = () =>
    fetchMock.mock.calls.map(([url]) => url).filter((url) => url.startsWith("api/diff"));

  describe("chat file path -> Files", () => {
    it("renders synchronous SidePanel chrome during cold load, caches once loaded, and avoids flash on A->B or close+reopen", async () => {
      const chunk = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(chunk.promise);

      const app = bootWithMessages("Check `src/a.ts` and `src/b.ts`.");
      const linkA = app.getByText("src/a.ts");
      const linkB = app.getByText("src/b.ts");

      fireEvent.click(linkA);
      const filesPanel = panel("Files")!;
      expect(filesPanel).not.toBeNull();
      expect(filesPanel.querySelector(".side-panel-title")?.textContent).toBe("Files");
      expect(filesPanel.querySelector(".side-panel-sub")?.textContent).toBe("clice");
      expect(filesPanel.querySelector(".side-panel-close")).not.toBeNull();
      expect(within(filesPanel).getByRole("status").textContent).toBe("Loading files…");
      expect(fileFetches()).toEqual([]);

      await act(async () => {
        chunk.resolve({ default: FilesPanel });
        await chunk.promise;
      });
      await flushEffects();

      expect(fileFetches()).toEqual(["api/file?ws=lead&path=src%2Fa.ts"]);
      expect(filesPanel.textContent).toContain("contents of src/a.ts");
      expect(loader).toHaveBeenCalledTimes(1);

      // Subsequent A -> B switch stays warm with zero chunk-loading flash.
      fireEvent.click(linkB);
      expect(within(panel("Files")!).queryByRole("status")).toBeNull();
      await flushEffects();
      expect(fileFetches()).toEqual([
        "api/file?ws=lead&path=src%2Fa.ts",
        "api/file?ws=lead&path=src%2Fb.ts",
      ]);
      expect(panel("Files")!.textContent).toContain("contents of src/b.ts");
      expect(loader).toHaveBeenCalledTimes(1);

      // Closing and reopening renders the cached FilesPanel synchronously with zero flash.
      fireEvent.click(panel("Files")!.querySelector(".side-panel-close")!);
      expect(panel("Files")).toBeNull();
      fireEvent.click(linkA);
      expect(panel("Files")).not.toBeNull();
      expect(within(panel("Files")!).queryByRole("status")).toBeNull();
      await flushEffects();
      expect(panel("Files")!.textContent).toContain("contents of src/a.ts");
      expect(loader).toHaveBeenCalledTimes(1);
    });

    it("lands on file B (never stale A) when switching mid-load", async () => {
      const chunk = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(chunk.promise);

      const app = bootWithMessages("Compare `src/a.ts` with `src/b.ts`.");
      const linkA = app.getByText("src/a.ts");
      const linkB = app.getByText("src/b.ts");

      fireEvent.click(linkA);
      expect(within(panel("Files")!).getByRole("status").textContent).toBe("Loading files…");

      fireEvent.click(linkB);
      expect(loader).toHaveBeenCalledTimes(1);
      expect(fileFetches()).toEqual([]);

      await act(async () => {
        chunk.resolve({ default: FilesPanel });
        await chunk.promise;
      });
      await flushEffects();

      expect(fileFetches()).toEqual(["api/file?ws=lead&path=src%2Fb.ts"]);
      expect(panel("Files")!.textContent).toContain("contents of src/b.ts");
      expect(panel("Files")!.textContent).not.toContain("contents of src/a.ts");
    });

    it("ignores late chunk resolution when the Files panel closes before it settles", async () => {
      const chunk = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(chunk.promise);

      const app = bootWithMessages("Open `src/a.ts`.");
      fireEvent.click(app.getByText("src/a.ts"));
      expect(panel("Files")).not.toBeNull();
      expect(loader).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(panel("Files")!, { key: "Escape" });
      expect(panel("Files")).toBeNull();

      await act(async () => {
        chunk.resolve({ default: FilesPanel });
        await chunk.promise;
      });
      await flushEffects();

      expect(panel("Files")).toBeNull();
      expect(fileFetches()).toEqual([]);
    });

    it("shows an in-panel error with Retry on chunk failure and recovers on retry", async () => {
      const first = deferred<LoadedPanel>();
      const second = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);

      const app = bootWithMessages("Inspect `src/a.ts`.");
      fireEvent.click(app.getByText("src/a.ts"));

      await act(async () => {
        first.reject(new Error("chunk failed"));
        await first.promise.catch(() => {});
      });

      const filesPanel = panel("Files")!;
      expect(filesPanel).not.toBeNull();
      expect(within(filesPanel).getByRole("alert").textContent).toMatch(/Could not load files/);
      const retry = within(filesPanel).getByRole("button", { name: "Retry" });
      expect(retry.classList.contains("panel-btn")).toBe(true);

      retry.focus();
      fireEvent.click(retry);
      expect(document.activeElement).toBe(filesPanel);
      expect(within(filesPanel).getByRole("status").textContent).toBe("Loading files…");
      expect(loader).toHaveBeenCalledTimes(2);

      await act(async () => {
        second.resolve({ default: FilesPanel });
        await second.promise;
      });
      await flushEffects();

      expect(fileFetches()).toEqual(["api/file?ws=lead&path=src%2Fa.ts"]);
      expect(filesPanel.textContent).toContain("contents of src/a.ts");
    });

    it("keeps focus inside SidePanel during Retry so Escape still closes it while pending", async () => {
      const first = deferred<LoadedPanel>();
      const second = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);

      const app = bootWithMessages("Inspect `src/a.ts`.");
      fireEvent.click(app.getByText("src/a.ts"));

      await act(async () => {
        first.reject(new Error("chunk failed"));
        await first.promise.catch(() => {});
      });

      const filesPanel = panel("Files")!;
      const retry = within(filesPanel).getByRole("button", { name: "Retry" });
      retry.focus();
      fireEvent.click(retry);

      expect(loader).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(filesPanel);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(panel("Files")).toBeNull();

      await act(async () => {
        second.resolve({ default: FilesPanel });
        await second.promise;
      });
      await flushEffects();
      expect(panel("Files")).toBeNull();
      expect(fileFetches()).toEqual([]);
    });

    it("resets the render error boundary cleanly when switching to another file", async () => {
      using consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      function ThrowingForBad(props: ComponentProps<typeof FilesPanel>) {
        if (props.target.path === "src/bad.ts") throw new Error("render boom");
        return <FilesPanel {...props} />;
      }
      const chunk = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(chunk.promise);

      const app = bootWithMessages("Check `src/bad.ts` then `src/good.ts`.");
      fireEvent.click(app.getByText("src/bad.ts"));

      await act(async () => {
        chunk.resolve({ default: ThrowingForBad });
        await chunk.promise;
      });

      const filesPanel = panel("Files")!;
      expect(within(filesPanel).getByRole("alert").textContent).toMatch(/Could not load files/);
      expect(consoleError).toHaveBeenCalled();

      fireEvent.click(app.getByText("src/good.ts"));
      expect(within(filesPanel).queryByRole("alert")).toBeNull();
      await flushEffects();
      expect(filesPanel.textContent).toContain("contents of src/good.ts");
      expect(loader).toHaveBeenCalledTimes(1);
    });
  });

  describe("Changes -> diff -> Files", () => {
    it("cold-loads Changes inside synchronous SidePanel chrome, inspects diff, and opens in Files warmly", async () => {
      const chunk = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(chunk.promise);

      bootWithMessages("Ready.");
      fireEvent.click(rail("Changes"));

      const changesPanel = panel("Changes")!;
      expect(changesPanel).not.toBeNull();
      expect(changesPanel.querySelector(".side-panel-title")?.textContent).toBe("Changes");
      expect(changesPanel.querySelector(".side-panel-sub")?.textContent).toBe(lead.name);
      expect(within(changesPanel).getByRole("status").textContent).toBe("Loading changes…");
      expect(diffFetches()).toEqual([]);

      await act(async () => {
        chunk.resolve({ default: FilesPanel });
        await chunk.promise;
      });
      await flushEffects();

      expect(diffFetches()).toEqual([`api/diff?ws=lead&dir=${encodeURIComponent(lead.cwd)}`]);
      const changedEntry = within(changesPanel).getByRole("button", { name: /changed\.ts/ });
      await flushEffects(() => fireEvent.click(changedEntry));

      expect(changesPanel.textContent).toContain("+new");
      const openBtn = within(changesPanel).getByRole("button", { name: "Open" });
      fireEvent.click(openBtn);

      // Opening the changed file in Files reuses the cached chunk with zero loading flash.
      expect(panel("Changes")).toBeNull();
      const filesPanel = panel("Files")!;
      expect(filesPanel).not.toBeNull();
      expect(within(filesPanel).queryByRole("status")).toBeNull();
      await flushEffects();
      expect(filesPanel.textContent).toContain(`contents of ${lead.cwd}/src/changed.ts`);
      expect(loader).toHaveBeenCalledTimes(1);
    });

    it("lands on workspace B diff (never stale A) on mid-load workspace switch and opens in Files warmly", async () => {
      const chunk = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(chunk.promise);

      const app = bootWithMessages("Ready.");
      fireEvent.click(rail("Changes"));
      expect(within(panel("Changes")!).getByRole("status").textContent).toBe("Loading changes…");

      // Switch to worker workspace while the Changes chunk is still pending.
      fireEvent.click(app.getByText(worker.name, { selector: ".task-name-text .clip" }));
      frame();
      expect(panel("Changes")!.querySelector(".side-panel-sub")?.textContent).toBe(worker.name);
      expect(loader).toHaveBeenCalledTimes(1);
      expect(diffFetches()).toEqual([]);

      await act(async () => {
        chunk.resolve({ default: FilesPanel });
        await chunk.promise;
      });
      await flushEffects();

      expect(diffFetches()).toEqual([`api/diff?ws=w1&dir=${encodeURIComponent(worker.cwd)}`]);
      const changesPanel = panel("Changes")!;
      const changedEntry = within(changesPanel).getByRole("button", { name: /worker-changed\.ts/ });
      await flushEffects(() => fireEvent.click(changedEntry));
      expect(changesPanel.textContent).toContain("+new-w");

      fireEvent.click(within(changesPanel).getByRole("button", { name: "Open" }));
      expect(panel("Changes")).toBeNull();
      const filesPanel = panel("Files")!;
      expect(filesPanel).not.toBeNull();
      expect(within(filesPanel).queryByRole("status")).toBeNull();
      await flushEffects();
      expect(filesPanel.textContent).toContain(`contents of ${worker.cwd}/src/worker-changed.ts`);
      expect(loader).toHaveBeenCalledTimes(1);
    });

    it("ignores late chunk resolution when Changes closes before the chunk settles", async () => {
      const chunk = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(chunk.promise);

      bootWithMessages("Ready.");
      fireEvent.click(rail("Changes"));
      expect(panel("Changes")).not.toBeNull();
      expect(loader).toHaveBeenCalledTimes(1);

      fireEvent.click(panel("Changes")!.querySelector(".side-panel-close")!);
      expect(panel("Changes")).toBeNull();

      await act(async () => {
        chunk.resolve({ default: FilesPanel });
        await chunk.promise;
      });
      await flushEffects();

      expect(panel("Changes")).toBeNull();
      expect(diffFetches()).toEqual([]);
    });

    it("recovers Changes from a chunk load failure via in-panel Retry", async () => {
      const first = deferred<LoadedPanel>();
      const second = deferred<LoadedPanel>();
      using loader = vi
        .spyOn(filesPanelLoader, "loadFilesPanel")
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);

      bootWithMessages("Ready.");
      fireEvent.click(rail("Changes"));

      await act(async () => {
        first.reject(new Error("network error"));
        await first.promise.catch(() => {});
      });

      const changesPanel = panel("Changes")!;
      expect(within(changesPanel).getByRole("alert").textContent).toMatch(/Could not load changes/);
      const retry = within(changesPanel).getByRole("button", { name: "Retry" });
      expect(retry.classList.contains("panel-btn")).toBe(true);

      fireEvent.click(retry);
      expect(within(changesPanel).getByRole("status").textContent).toBe("Loading changes…");
      expect(loader).toHaveBeenCalledTimes(2);

      await act(async () => {
        second.resolve({ default: FilesPanel });
        await second.promise;
      });
      await flushEffects();

      expect(changesPanel.textContent).toContain("changed.ts");
    });
  });
});
