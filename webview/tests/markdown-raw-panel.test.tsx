import { fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HtmlPreview } from "../src/media/HtmlPreview";
import { RawTextPanel } from "../src/panels/RawTextPanel";
import { buildExcerpt } from "../src/ui/planSource";

afterEach(() => vi.unstubAllGlobals());

it("warns about incomplete snippets, and never transfers script permission to another block", () => {
  const panel = (source: string) => (
    <RawTextPanel
      initialWidth={null}
      onClose={() => {}}
      view={{
        block: { ...buildExcerpt(source, "htm"), unclosed: true },
        sender: "Lead",
        time: "",
        messageId: "m",
        opener: null,
      }}
    />
  );
  const { container, getByText, rerender } = render(
    panel('<img src="https://example.test/a"><script>1</script>'),
  );
  expect(getByText("Incomplete fence")).toBeTruthy();
  expect(getByText("External resources blocked")).toBeTruthy();
  fireEvent.click(getByText("Run JS"));
  expect(container.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
  rerender(panel("<script>2</script>"));
  expect(container.querySelector("iframe")?.getAttribute("sandbox")).toBe("");
  rerender(panel('<img src="https://example.test/a"><script>1</script>'));
  expect(container.querySelector("iframe")?.getAttribute("sandbox")).toBe("");
});

it("uses the file grant URL for the frame and new tab, rotates the snapshot and revokes it on close", async () => {
  const requests: unknown[] = [];
  const deleted: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "DELETE") {
      deleted.push(url);
      return new Response();
    }
    const body = (await new Response(init.body).json()) as { mode: string };
    requests.push(body);
    return Response.json({
      id: body.mode,
      mode: body.mode,
      url: `/preview/${body.mode}`,
      expiresAt: Date.now() + 60000,
      truncated: true,
    });
  });
  const { container, findByRole, getByText, unmount } = render(
    <HtmlPreview
      context={{ kind: "workspace", wsId: "w" }}
      path="demo.html"
      viewport="responsive"
      onViewport={() => {}}
    />,
  );
  const link = () => findByRole("link", { name: "Open preview in a new tab" });
  expect((await link()).getAttribute("href")).toBe("/preview/static");
  expect(container.querySelector("iframe")?.getAttribute("src")).toBe("/preview/static");
  expect(getByText("Some folder assets omitted")).toBeTruthy();
  fireEvent.click(getByText("Run JS"));
  expect(container.querySelector('select[aria-label="Viewport width"]')).not.toBeNull();
  expect((await link()).getAttribute("href")).toBe("/preview/interactive");
  expect(requests[1]).toMatchObject({ snapshotId: "static", mode: "interactive" });
  unmount();
  expect(deleted).toEqual(["api/html-previews/interactive"]);
});
