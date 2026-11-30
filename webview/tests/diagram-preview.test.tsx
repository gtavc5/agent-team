import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DiagramCache } from "../src/chat/diagramCache";
import { MdBlock } from "../src/chat/markdown";

const renderDiagram = vi.hoisted(() => vi.fn());
vi.mock("../src/chat/diagramRender", () => ({ renderDiagram }));
const SVG = '<svg viewBox="0 0 100 40"><text x="4" y="20">Safe</text></svg>';
const source = "flowchart LR\nA --> B";
const fence = (text = source, lang = "mermaid") => (
  <MdBlock>{`\`\`\`${lang}\n${text}\n\`\`\``}</MdBlock>
);
const click = (view: ReturnType<typeof render>, name: string) =>
  fireEvent.click(view.getByRole("button", { name }));
const preview = (view: ReturnType<typeof render>) =>
  view.container.querySelector(".diagram-preview");
const pre = (view: ReturnType<typeof render>) => view.container.querySelector("pre")!;

let finish: (svg: string) => void;
function pendingRender() {
  renderDiagram.mockReturnValueOnce(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
}
const finishRender = () =>
  act(async () => {
    finish(SVG);
    await Promise.resolve();
  });

afterEach(() => {
  cleanup();
  renderDiagram.mockReset();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
});

it("renders on demand, returns to source, and copies that source even with a preview open", async () => {
  renderDiagram.mockResolvedValue(SVG);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const view = render(
    <>
      {fence(source, "MeRmAiD")}
      {fence("const a = 1", "ts")}
    </>,
  );
  expect(pre(view).hidden).toBe(false);
  expect(renderDiagram).not.toHaveBeenCalled();
  click(view, "Preview diagram");
  await waitFor(() => expect(preview(view)?.querySelector("svg text")?.textContent).toBe("Safe"));
  expect(pre(view).hidden).toBe(true);
  expect(renderDiagram).toHaveBeenCalledExactlyOnceWith(source, "mermaid", "light");
  fireEvent.click(view.getAllByRole("button", { name: "Copy" })[0]);
  await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(source));
  click(view, "Show code");
  expect(pre(view).hidden).toBe(false);
  expect(preview(view)).toBeNull();
});

it("dispatches DOT to Graphviz and leaves malformed source readable on failure", async () => {
  renderDiagram.mockRejectedValue(new Error("Syntax error on line 2\nverbose parser details"));
  const bad = "digraph { a -> }";
  const view = render(fence(bad, "DOT"));
  click(view, "Preview diagram");
  const alert = await view.findByRole("alert");
  expect(alert.previousElementSibling).toBe(pre(view).closest(".code-block"));
  expect(alert.textContent).toBe("Diagram preview failed: Syntax error on line 2");
  expect(renderDiagram).toHaveBeenCalledExactlyOnceWith(bad, "graphviz", "light");
  expect(pre(view).hidden).toBe(false);
  expect(pre(view).textContent).toBe(`${bad}\n`);
  expect(preview(view)).toBeNull();
  click(view, "Show code");
  expect(view.queryByRole("alert")).toBeNull();
});

it.each(["cancelled", "replaced"])(
  "ignores a late render after the preview is %s",
  async (mode) => {
    pendingRender();
    const updated = `${source}\nB --> C`;
    const view = render(fence());
    click(view, "Preview diagram");
    if (mode === "cancelled") click(view, "Show code");
    else view.rerender(fence(updated));
    await finishRender();
    expect(preview(view)).toBeNull();
    expect(pre(view).hidden).toBe(false);
    expect(pre(view).textContent).toBe(`${mode === "cancelled" ? source : updated}\n`);
  },
);

it("keeps the current diagram visible until its new theme finishes rendering", async () => {
  renderDiagram.mockResolvedValue(SVG);
  const view = render(fence());
  click(view, "Preview diagram");
  await waitFor(() => expect(preview(view)?.getAttribute("data-theme")).toBe("light"));
  pendingRender();
  document.documentElement.dataset.theme = "dark";
  await waitFor(() => expect(renderDiagram).toHaveBeenLastCalledWith(source, "mermaid", "dark"));
  expect(preview(view)?.getAttribute("data-theme")).toBe("light");
  expect(pre(view).hidden).toBe(true);
  await finishRender();
  expect(preview(view)?.getAttribute("data-theme")).toBe("dark");
});

it("coalesces off-window work, rejects stale jobs and counts UTF-16 bytes", async () => {
  const cache = new DiagramCache();
  const spec = { language: "mermaid", theme: "light", source } as const;
  const request = (key: string) => new Promise((resolve) => cache.request(key, spec, resolve));
  const offscreen = vi.fn();
  pendingRender();
  cache.request("row", spec, offscreen)();
  const answer = request("row");
  finish(SVG);
  expect(await answer).toEqual({ svg: SVG });
  expect(renderDiagram).toHaveBeenCalledTimes(1);
  expect(offscreen).not.toHaveBeenCalled();
  renderDiagram.mockResolvedValue(SVG);
  const jobs = ["a", "b", "c", "d"].map(request);
  expect(await request("overflow")).toHaveProperty("error");
  await Promise.all(jobs);
  renderDiagram.mockResolvedValue("界".repeat(32_650));
  for (const key of ["one", "two", "three"]) await request(key);
  expect(cache.peek("one")).toBeUndefined();
  expect(cache.peek("two")).toHaveLength(32_650);
  renderDiagram.mockResolvedValue("界".repeat(32_768));
  await request("oversized");
  expect(cache.peek("oversized")).toBeUndefined();
  cache.request("stale", spec, offscreen);
  cache.clear();
  await request("oversized");
  expect(cache.peek("stale")).toBeUndefined();
  expect(offscreen).not.toHaveBeenCalled();
});
