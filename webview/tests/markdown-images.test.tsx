import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MdBlock } from "../src/chat/markdown";
import { useDocumentNavigation } from "../src/documents/useDocumentNavigation";
import { FilesPanel } from "../src/panels/FilesPanel";
import { FilePreview } from "../src/project/NotesView";
import { textFile } from "./helpers/fileFixtures";

afterEach(() => vi.unstubAllGlobals());

it("offers the original upload for download in the Markdown lightbox", async () => {
  render(<MdBlock>{"![Photo](uploads/id.png)"}</MdBlock>);
  fireEvent.click(screen.getByRole("button", { name: "Photo" }));
  const link = await screen.findByRole("link", { name: "Download" });
  expect(link.getAttribute("href")).toBe("uploads/id.png?download=1");
});

it("FilesPanel loads a relative Markdown image from the document's folder", async () => {
  const path = "/w/docs/guide.md";
  const file = textFile(path, "![Chart](../img/%E5%9B%BE%20a.png)");
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json(file)));
  render(<FilesPanel wsId="w1" target={{ path }} roots={[]} />);

  expect((await screen.findByRole("img", { name: "Chart" })).getAttribute("src")).toBe(
    "api/file/raw?ws=w1&path=%2Fw%2Fimg%2F%E5%9B%BE%20a.png",
  );
});

it("FilePreview loads a relative Markdown image from the resolved note's folder", async () => {
  const ref = "notes/nested/guide.md";
  const file = textFile(`/p/${ref}`, "![Chart](./figures/b.png)", { ref });
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json(file)));
  const { result } = renderHook(() => useDocumentNavigation({ path: "guide.md" }));
  render(<FilePreview project="p1" nav={result.current} onClose={vi.fn()} />);

  expect((await screen.findByRole("img", { name: "Chart" })).getAttribute("src")).toBe(
    "api/file/raw?project=p1&path=notes%2Fnested%2Ffigures%2Fb.png",
  );
});
