import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent } from "@testing-library/react";
import { message } from "./helpers/fixtures";
import { bootProjectApp, cliceProject, cliceSessions, stubAppSocket } from "./helpers/projectApp";
import { deferred } from "./helpers/deferred";
import { flushEffects } from "./helpers/appTestKit";

const now = Date.now();
const { lead, worker } = cliceSessions(now);
const fileResponse = (body: object) => Response.json(body);

beforeEach(() => {
  stubAppSocket();
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(fileResponse({ kind: "dir", path: lead.cwd, truncated: false, entries: [] })),
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());

const boot = () => bootProjectApp([lead, worker], [cliceProject(now)], lead.id);
const rail = (label: string) =>
  fireEvent.click(document.querySelector(`.side-rail [aria-label="${label}"]`)!);
const panel = () => document.querySelector(".side-panel") as HTMLElement;
it("saves the panel pin choice and restores it on reopen", () => {
  const first = boot();
  rail("Agents and sessions");
  expect(panel().className).toContain("docked");
  fireEvent.click(document.querySelector(".side-panel-pin")!);
  first.unmount();
  boot();
  rail("Agents and sessions");
  expect(panel().className).toContain("floating");
});

it("restores the next panel and lets only a deliberate Escape close it", () => {
  boot();
  rail("Agents and sessions");
  fireEvent.click(document.querySelector(".side-panel-max")!);
  expect(panel().className).toContain("maximized");
  expect(document.querySelector(".side-panel-resize")).toBeNull();
  rail("Files");
  expect(panel().className).not.toContain("maximized");
  fireEvent.keyDown(panel(), { key: "Escape", isComposing: true });
  expect(panel().getAttribute("aria-label")).toBe("Files");
  fireEvent.keyDown(panel(), { key: "Escape" });
  expect(panel()).toBeNull();
});

it("clamps the saved panel width to leave room for chat and resets it on double-click", () => {
  vi.stubGlobal("innerWidth", 2560);
  const first = boot();
  rail("Agents and sessions");
  const edge = () => document.querySelector(".side-panel-resize")!;
  fireEvent.pointerDown(edge(), { clientX: 2000, pointerId: 1 });
  fireEvent.pointerMove(edge(), { clientX: 1800, pointerId: 1 });
  fireEvent.pointerUp(edge(), { pointerId: 1 });
  expect(panel().style.width).toBe("760px");
  expect(localStorage.getItem("listPanelWidth")).toBe("760");
  first.unmount();
  vi.stubGlobal("innerWidth", 1000);
  boot();
  rail("Agents and sessions");
  expect(panel().style.width).toBe("336px");
  fireEvent.doubleClick(edge());
  expect(localStorage.getItem("listPanelWidth")).toBeNull();
});

it("routes a repeated file link to the selected session and ignores its retired panel response", async () => {
  const late = deferred<ReturnType<typeof fileResponse>>();
  const url = "api/file?ws=lead&path=src%2Fa.ts";
  const contents = (content: string) =>
    fileResponse({
      kind: "text",
      path: `${lead.cwd}/src/a.ts`,
      size: content.length,
      content,
      truncated: false,
    });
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
  await flushEffects(() => fireEvent.click(link));
  await flushEffects(() => fireEvent.click(link));
  expect(reads).toHaveBeenCalledTimes(2);
  expect(panel().textContent).toContain("new body");
  await flushEffects(() => late.resolve(contents("old body")));
  expect(panel().textContent).toContain("new body");
  expect(panel().textContent).not.toContain("old body");
});
