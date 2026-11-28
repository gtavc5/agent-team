import { afterEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { FilesPanel } from "../src/panels/FilesPanel";
import { parseDiff, pickRows } from "../src/panels/ChangesView";
import { pickLines } from "../src/panels/selection";

it("quotes touched file lines, not zero-width selections or a line touched only at its start", () => {
  const source = "one\ntwo\nthree\n";
  expect(pickLines(source, 5, 10)).toEqual({ from: 2, to: 3, text: "two\nthree" });
  expect(pickLines(source, 4, 8)).toEqual({ from: 2, to: 2, text: "two" });
  expect(pickLines(source, 3, 10)).toEqual({ from: 2, to: 3, text: "two\nthree" });
  expect(pickLines(source, 3, 3)).toBeNull();
});

it("uses old line numbers for removal-only diff selections and ignores hunk headings", () => {
  const rows = parseDiff("@@ -10,3 +20,3 @@\n a\n-b\n+B\n c\n\\ No newline at end of file");
  expect(pickRows(rows)).toEqual({ from: 20, to: 22, text: "@@ -10,3 +20,3 @@\n a\n-b\n+B\n c" });
  expect(pickRows(rows.slice(2, 3))).toEqual({ from: 11, to: 11, text: "-b" });
  expect(pickRows(rows.slice(0, 1))).toBeNull();
});

function select(start: Node, from: number, end: Node, to: number) {
  const range = document.createRange();
  range.setStart(start, from);
  range.setEnd(end, to);
  act(() => {
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
}
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  vi.unstubAllGlobals();
});

it("hands off the selected diff with its resolved file identity and drops it on leaving the diff", async () => {
  const path = "src/lex.cpp";
  const file = { kind: "text", path: `/w/${path}`, size: 21, content: "int a;\nint b;\nint c;\n" };
  const change = { path, status: "modified", added: 1, removed: 1 };
  const changes = {
    top: "/w",
    branch: "feature",
    base: "origin/main",
    against: "a".repeat(40),
    files: [change],
  };
  const diff = { path, diff: "@@ -1,3 +1,3 @@\n int a;\n-int b;\n+int b2;\n int c;\n" };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const body = url.startsWith("api/diff/file")
        ? diff
        : url.startsWith("api/diff")
          ? changes
          : file;
      return Promise.resolve(Response.json(body));
    }),
  );
  const onAsk = vi.fn();
  const { container, getByTitle, queryByTitle } = render(
    <FilesPanel wsId="w1" target={{ path }} roots={[{ label: "w", path: "/w" }]} onAsk={onAsk} />,
  );
  const ask = "Ask about these lines in the chat";
  fireEvent.click(getByTitle("Changes against the base branch"));
  const enterDiff = async () => {
    await waitFor(() => expect(container.querySelector(".change-entry")).not.toBeNull());
    fireEvent.click(container.querySelector(".change-entry")!);
    await waitFor(() => expect(container.querySelector(".diff-row")).not.toBeNull());
    await act(async () => {});
    return container.querySelectorAll(".diff-row .diff-code");
  };
  const [, context, removed, added, next] = await enterDiff();
  expect(queryByTitle(ask)).toBeNull();
  select(removed.firstChild!, 0, added, added.childNodes.length);
  fireEvent.click(getByTitle(ask));
  expect(onAsk).toHaveBeenCalledExactlyOnceWith({
    path: `/w/${path}`,
    lang: "diff",
    from: 2,
    to: 2,
    text: "-int b;\n+int b2;",
  });

  // A triple click reaches the next row's start without selecting its contents.
  select(context.firstChild!.firstChild ?? context, 0, removed, 0);
  fireEvent.click(getByTitle(ask));
  expect(onAsk).toHaveBeenLastCalledWith({
    path: `/w/${path}`,
    lang: "diff",
    from: 1,
    to: 1,
    text: " int a;",
  });
  select(context, 0, next, next.childNodes.length);
  expect(getByTitle(ask).textContent).toBe("Ask · L1–3");
  fireEvent.click(getByTitle("All changes"));
  await enterDiff();
  expect(queryByTitle(ask)).toBeNull();
});
