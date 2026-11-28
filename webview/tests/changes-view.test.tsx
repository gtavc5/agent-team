import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { FilesPanel } from "../src/panels/FilesPanel";
import { parseDiff, type Changes } from "../src/panels/ChangesView";
const listing = { kind: "dir", path: "/w", truncated: false, entries: [] };
const changes: Changes = {
  top: "/w",
  branch: "feature",
  base: "origin/main",
  against: "a".repeat(40),
  truncated: false,
  files: [
    { path: "src/lexer.cpp", status: "modified", added: 3, removed: 1 },
    { path: "docs/new.md", status: "untracked", added: 2, removed: 0 },
    { path: "old.png", status: "deleted", added: null, removed: null },
  ],
};
const diff = {
  path: "src/lexer.cpp",
  binary: false,
  truncated: false,
  diff: "@@ -1 +1 @@\n-old\n+new\n",
};

describe("changed files", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const body = url.startsWith("api/diff/file")
          ? diff
          : url.startsWith("api/diff")
            ? changes
            : listing;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const panel = () =>
    render(<FilesPanel wsId="w1" target={{ path: "." }} roots={[{ label: "w", path: "/w" }]} />);

  it("opens a diff and keeps folders folded when returning to Changes", async () => {
    const { container, getByTitle, queryByTitle, findByTitle } = panel();
    await waitFor(() => expect(container.querySelector(".dir-view")).not.toBeNull());
    fireEvent.click(getByTitle("Changes against the base branch"));
    fireEvent.click(await findByTitle("docs"));
    expect(queryByTitle("docs/new.md")).toBeNull();
    expect(getByTitle("old.png").textContent).toContain("binary");
    fireEvent.click(getByTitle("src/lexer.cpp"));
    await waitFor(() =>
      expect(container.querySelector(".diff-view")?.textContent).toContain("new"),
    );
    fireEvent.click(getByTitle("All changes"));
    await findByTitle("docs");
    expect(queryByTitle("docs/new.md")).toBeNull();
    fireEvent.click(getByTitle("Files"));
    fireEvent.click(getByTitle("Changes against the base branch"));
    expect((await findByTitle("docs")).getAttribute("aria-expanded")).toBe("false");
  });

  it("reads a diff's line numbers on both sides", () => {
    expect(parseDiff("@@ -1 +1,2 @@\n-a\n+b\n+c\n")).toEqual([
      { kind: "hunk", text: "@@ -1 +1,2 @@" },
      { kind: "del", old: 1, text: "a" },
      { kind: "add", new: 1, text: "b" },
      { kind: "add", new: 2, text: "c" },
    ]);
  });
});
