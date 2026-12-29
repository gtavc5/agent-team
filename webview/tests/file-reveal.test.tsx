// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FilesPanel } from "../src/panels/FilesPanel";

const binaryView = {
  kind: "binary" as const,
  path: "sub/archive.bin",
  size: 3984588,
};

afterEach(() => vi.unstubAllGlobals());

it("local browser click on open raw calls the reveal endpoint instead of opening a tab", async () => {
  const fetchMock = vi.fn((url: string, _init?: RequestInit) =>
    Promise.resolve(
      url === "api/file/reveal" ? Response.json({ ok: true }) : Response.json(binaryView),
    ),
  );
  const openSpy = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("open", openSpy);
  render(<FilesPanel wsId="w1" target={{ path: "sub/archive.bin" }} roots={[]} />);

  const link = await screen.findByText(/^(open raw|查看原始文件)$/);
  await act(() => {
    fireEvent.click(link);
    return Promise.resolve();
  });
  await waitFor(() => {
    expect(fetchMock.mock.calls.some(([u]) => u === "api/file/reveal")).toBe(true);
  });
  const call = fetchMock.mock.calls.find(([u]) => u === "api/file/reveal")!;
  const init = call[1];
  expect(init?.method).toBe("POST");
  const body = init?.body;
  expect(typeof body).toBe("string");
  expect(JSON.parse(typeof body === "string" ? body : "{}")).toMatchObject({
    ws: "w1",
    path: "sub/archive.bin",
  });
  expect(openSpy).not.toHaveBeenCalled();
});

it("falls back to opening raw bytes in a new tab when the reveal endpoint rejects", async () => {
  const fetchMock = vi.fn((url: string) =>
    Promise.resolve(
      url === "api/file/reveal"
        ? Response.json({ error: "forbidden" }, { status: 403 })
        : Response.json(binaryView),
    ),
  );
  const openSpy = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("open", openSpy);
  render(<FilesPanel wsId="w1" target={{ path: "sub/archive.bin" }} roots={[]} />);

  const link = await screen.findByText(/^(open raw|查看原始文件)$/);
  await act(() => {
    fireEvent.click(link);
    return Promise.resolve();
  });
  await waitFor(() => {
    expect(openSpy).toHaveBeenCalledWith(
      expect.stringContaining("api/file/raw?"),
      "_blank",
      "noopener,noreferrer",
    );
  });
});
