import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HtmlPreview } from "../src/media/HtmlPreview";
import { RawTextPanel } from "../src/panels/RawTextPanel";
import { bindPreview, listenToPreviews } from "../src/media/previewSelection";
import { buildExcerpt } from "../src/ui/planSource";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("accepts only bounded actions on the port bound to the expected opaque frame and token", async () => {
  const { container } = render(
    <>
      <iframe />
      <iframe />
    </>,
  );
  const [target, other] = container.querySelectorAll("iframe");
  const action = vi.fn();
  const stop = listenToPreviews({
    ink: () => ({
      active: true,
      picking: true,
      intent: "ask",
      editingKey: null,
      adjustEdge: null,
      picks: [],
    }),
    action,
  });
  const unbind = bindPreview(target, "secret", "frame", "Report");
  const channels: MessageChannel[] = [];
  function connect(source: HTMLIFrameElement, token: string, origin = "null") {
    const channel = new MessageChannel();
    channels.push(channel);
    window.dispatchEvent(
      new MessageEvent("message", {
        source: source.contentWindow,
        origin,
        data: { type: "yaat-preview", token },
        ports: [channel.port1],
      }),
    );
    return channel.port2;
  }
  try {
    const hit = { type: "stroke", start: 1, end: 5, heading: "Title", exact: "Test" };
    connect(other, "secret");
    connect(target, "wrong");
    connect(target, "secret", location.origin);
    const port = connect(target, "secret");
    port.postMessage("{");
    port.postMessage(JSON.stringify({ ...hit, end: 6 }));
    port.postMessage(JSON.stringify({ ...hit, heading: "x".repeat(241) }));
    port.postMessage(JSON.stringify({ ...hit, heading: `html-preview/${"a".repeat(43)}/hidden` }));
    port.postMessage(JSON.stringify({ type: "shortcut", key: "Enter" }));
    port.postMessage(JSON.stringify({ ...hit, html: "<script>untrusted</script>" }));
    await vi.waitFor(() =>
      expect(action).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: "frame", label: "Report" }),
        hit,
      ),
    );
  } finally {
    stop();
    unbind();
    for (const channel of channels) {
      channel.port1.close();
      channel.port2.close();
    }
  }
});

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
  expect(getByText("Incomplete HTML block")).toBeTruthy();
  expect(getByText("External resources blocked")).toBeTruthy();
  fireEvent.click(getByText("Run JS"));
  expect(container.querySelector("iframe")?.srcdoc).toContain("script-src 'unsafe-inline'");
  rerender(panel("<script>2</script>"));
  expect(container.querySelector("iframe")?.srcdoc).toContain("script-src 'nonce-");
  rerender(panel('<img src="https://example.test/a"><script>1</script>'));
  expect(container.querySelector("iframe")?.srcdoc).toContain("script-src 'nonce-");
});

it("keeps the preview past its initial expiry, rotates the snapshot and revokes it on close", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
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
  const { container, getByRole, getByText, unmount } = render(
    <HtmlPreview
      context={{ kind: "workspace", wsId: "w" }}
      path="demo.html"
      viewport="responsive"
      onViewport={() => {}}
    />,
  );
  const link = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    return getByRole("link", { name: "Open preview in a new tab" });
  };
  expect((await link()).getAttribute("href")).toBe("/preview/static");
  expect(container.querySelector("iframe")?.getAttribute("src")).toMatch(
    /^\/preview\/static\?embed=[a-f0-9]{32}$/,
  );
  expect(getByText("Some folder assets omitted")).toBeTruthy();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(container.querySelector("iframe")?.getAttribute("src")).toMatch(/^\/preview\/static\?/);
  const toggle = getByRole("button", { name: "Run JS" });
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-busy")).toBe("true");
  expect(container.querySelector('select[aria-label="Viewport width"]')).not.toBeNull();
  expect((await link()).getAttribute("href")).toBe("/preview/interactive");
  expect(getByRole("button", { name: "JS On" })).toBe(toggle);
  expect(toggle.hasAttribute("aria-busy")).toBe(false);
  expect(requests[1]).toMatchObject({ snapshotId: "static", mode: "interactive" });
  unmount();
  expect(deleted).toEqual(["api/html-previews/interactive"]);
});
