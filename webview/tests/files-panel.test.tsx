import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MdBlock } from "../src/chat/markdown";
import { languageFor } from "../src/documents/CodeView";
import { fileIconName } from "../src/panels/FileIcon";
import { FilesPanel } from "../src/panels/FilesPanel";
import { FileOpenContext } from "../src/ui/fileRef";
import { directory, textFile } from "./helpers/fileFixtures";

afterEach(() => vi.unstubAllGlobals());

it("FilesPanel follows a note's notes/ link from the project notes root", async () => {
  const note = textFile("/p/notes/plan.md", "See `notes/rules.md`.", { ref: "notes/plan.md" });
  const fetchFile = vi.fn((url: string) =>
    Promise.resolve(Response.json(url.includes("plan.md") ? note : textFile("/p/notes/rules.md"))),
  );
  vi.stubGlobal("fetch", fetchFile);
  render(<FilesPanel wsId="w1" target={{ path: "notes/plan.md" }} roots={[]} />);

  const link = await screen.findByText("notes/rules.md");
  await act(() => {
    fireEvent.click(link);
    return Promise.resolve();
  });
  expect(new URL(fetchFile.mock.lastCall![0], document.baseURI).searchParams.get("path")).toBe(
    "/p/notes/rules.md",
  );
});

it("FilesPanel goes up one level from an unresolved workspace-relative path", async () => {
  const fetchFile = vi.fn((_url: string) =>
    Promise.resolve(Response.json({ error: "No such file or directory" }, { status: 404 })),
  );
  vi.stubGlobal("fetch", fetchFile);
  render(<FilesPanel wsId="w1" target={{ path: "." }} roots={[]} />);

  await screen.findByText("No such file or directory");
  await act(() => {
    fireEvent.click(screen.getByTitle("Parent folder"));
    return Promise.resolve();
  });
  expect(new URL(fetchFile.mock.lastCall![0], document.baseURI).searchParams.get("path")).toBe(
    "..",
  );
});

it("FilesPanel goes to the parent of a Windows file", async () => {
  const path = "C:\\Users\\me\\yaat\\src\\app.ts";
  const parent = "C:\\Users\\me\\yaat\\src";
  const fetchFile = vi.fn((url: string) => {
    const requested = new URL(url, document.baseURI).searchParams.get("path");
    return Promise.resolve(Response.json(requested === path ? textFile(path) : directory(parent)));
  });
  vi.stubGlobal("fetch", fetchFile);
  render(<FilesPanel wsId="w1" target={{ path }} roots={[]} />);

  await screen.findByText("x");
  await act(() => {
    fireEvent.click(screen.getByTitle("Parent folder"));
    return Promise.resolve();
  });
  expect(new URL(fetchFile.mock.lastCall![0], document.baseURI).searchParams.get("path")).toBe(
    parent,
  );
});

it("opens the target of a Markdown link around a code span once", () => {
  const open = vi.fn();
  render(
    <FileOpenContext.Provider value={open}>
      <MdBlock>{"[`src/a.ts`](src/a.ts:12)"}</MdBlock>
    </FileOpenContext.Provider>,
  );
  fireEvent.click(screen.getByText("src/a.ts"));
  expect(open.mock.calls).toEqual([["src/a.ts:12"]]);
});

it("opens a Codex desktop link to a Windows path with spaces", () => {
  const open = vi.fn();
  render(
    <FileOpenContext.Provider value={open}>
      <MdBlock>{"[spaced](<C:\\Users\\John Doe\\Desktop\\报告.md#L5>)"}</MdBlock>
    </FileOpenContext.Provider>,
  );
  fireEvent.click(screen.getByText("spaced"));
  expect(open.mock.calls).toEqual([["C:\\Users\\John Doe\\Desktop\\报告.md#L5"]]);
});

it("FileIcon uses its fallback for a file named constructor", () => {
  expect(fileIconName("constructor")).toBe(fileIconName("unknown-file"));
});

it("CodeView treats the constructor extension as plain text", () => {
  expect(languageFor("a.constructor")).toBeNull();
});

it("FilesPanel reports an image request that received an HTML login page", async () => {
  const path = "/w/a.png";
  vi.stubGlobal("fetch", (url: string) =>
    Promise.resolve(
      url.startsWith("api/file/raw?")
        ? new Response("<form>Sign in</form>", { headers: { "content-type": "text/html" } })
        : Response.json({ kind: "image", path, size: 11 }),
    ),
  );
  render(<FilesPanel wsId="w1" target={{ path }} roots={[]} />);

  const preview = await waitFor(
    () => screen.queryByText(/not an image/i) ?? screen.getByRole("img"),
  );
  if (preview instanceof HTMLImageElement) {
    await act(() => {
      fireEvent.error(preview);
      return Promise.resolve();
    });
  }
  expect(screen.getByText(/not an image/i)).toBeTruthy();
});

it("FilesPanel offers a download of the original PNG", async () => {
  const path = "/w/a.png";
  vi.stubGlobal("fetch", (url: string) =>
    Promise.resolve(
      url.startsWith("api/file/raw?")
        ? new Response(null, { headers: { "content-type": "image/png" } })
        : Response.json({ kind: "image", path, size: 11 }),
    ),
  );
  render(<FilesPanel wsId="w1" target={{ path }} roots={[]} />);

  await screen.findByRole("img");
  const link = screen.getByRole("link", { name: "Download" });
  expect(link.getAttribute("href")).toBe("api/file/raw?ws=w1&path=%2Fw%2Fa.png&download=1");
  expect(link.getAttribute("download")).toBe("a.png");
});
