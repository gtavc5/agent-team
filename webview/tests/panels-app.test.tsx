import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent } from "@testing-library/react";
import { message } from "./helpers/fixtures";
import { bootProjectApp, cliceProject, cliceSessions, stubAppSocket } from "./helpers/projectApp";
import { deferred } from "./helpers/deferred";
import { directory, textFile, jsonReply } from "./helpers/fileFixtures";
import { flushEffects, flushLazyFilesPanel } from "./helpers/appTestKit";

const now = Date.now();
const { lead, worker } = cliceSessions(now);
beforeEach(() => {
  stubAppSocket();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => jsonReply(directory(lead.cwd))),
  );
});
afterEach(() => vi.unstubAllGlobals());

const boot = () => bootProjectApp([lead, worker], [cliceProject(now)], lead.id);
const rail = (label: string) =>
  fireEvent.click(document.querySelector(`.side-rail [aria-label="${label}"]`)!);
const panel = () => document.querySelector(".side-panel") as HTMLElement;
it("saves the panel pin choice and restores it on reopen", () => {
  const first = boot();
  fireEvent.click(document.querySelector(".agents-chip")!);
  expect(panel().querySelector(".side-panel-pin")?.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(document.querySelector(".side-panel-pin")!);
  first.unmount();
  boot();
  fireEvent.click(document.querySelector(".agents-chip")!);
  expect(panel().querySelector(".side-panel-pin")?.getAttribute("aria-pressed")).toBe("false");
});

it("restores the next panel and lets only a deliberate Escape close it", () => {
  boot();
  fireEvent.click(document.querySelector(".agents-chip")!);
  fireEvent.click(document.querySelector(".side-panel-max")!);
  expect(panel().querySelector(".side-panel-max")?.getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector(".side-panel-resize")).toBeNull();
  rail("Files");
  expect(panel().querySelector(".side-panel-max")?.getAttribute("aria-pressed")).toBe("false");
  fireEvent.keyDown(panel(), { key: "Escape", isComposing: true });
  expect(panel().getAttribute("aria-label")).toBe("Files");
  fireEvent.keyDown(panel(), { key: "Escape" });
  expect(panel()).toBeNull();
});

it("routes a repeated file link to the selected session and ignores its retired panel response", async () => {
  const late = deferred<Response>();
  const url = "api/file?ws=lead&path=src%2Fa.ts";
  const contents = (content: string) => Response.json(textFile(`${lead.cwd}/src/a.ts`, content));
  const reads = vi
    .fn<() => Promise<Response>>()
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(contents("new body"));
  vi.stubGlobal(
    "fetch",
    vi.fn((requested: string) =>
      requested === url ? reads() : Promise.reject(new Error(requested)),
    ),
  );
  const app = boot();
  app.history("lead", [message("ref", { content: "Read `src/a.ts`.", timestamp: now })]);
  const link = await app.findByText("src/a.ts");
  await flushLazyFilesPanel(() => fireEvent.click(link));
  await flushLazyFilesPanel(() => fireEvent.click(link));
  expect(reads).toHaveBeenCalledTimes(2);
  expect(panel().textContent).toContain("new body");
  await flushEffects(() => late.resolve(contents("old body")));
  expect(panel().textContent).toContain("new body");
  expect(panel().textContent).not.toContain("old body");
});
