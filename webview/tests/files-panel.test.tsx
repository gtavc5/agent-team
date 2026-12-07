import { FileIcon } from "../src/panels/FileIcon";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { FilesPanel, type FileRoot, type CodeQuote, type FileView } from "../src/panels/FilesPanel";
import { INLINE_IMAGE_LIMIT } from "../src/panels/ImagePreview";
import { fileRoots } from "../src/panels/scope";
import { FileOpenContext, linkFileRef, parseFileRef } from "../src/ui/fileRef";
import { MdBlock } from "../src/chat/markdown";
import type { Workspace } from "../src/domain/client";
import { deferred } from "./helpers/deferred";
import { directory as dir, textFile as text } from "./helpers/fileFixtures";
import { flushEffects, selectCode } from "./helpers/appTestKit";

function stubFileViews(
  find: (path: string) => FileView | { error: string; status: number } | undefined,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = new URLSearchParams(url.split("?")[1]).get("path")!;
      const view = find(path) ?? { error: "No such file or directory", status: 404 };
      const status = "status" in view ? view.status : 200;
      return Promise.resolve({ ok: status === 200, status, json: () => Promise.resolve(view) });
    }),
  );
}

it("reads line ranges but rejects methods and unsafe schemes as file references", () => {
  expect(parseFileRef("src/a.ts:12-20")).toEqual({ path: "src/a.ts", line: 12, endLine: 20 });
  expect(parseFileRef("ws.send")).toBeNull();
  expect(linkFileRef("javascript:alert(1)")).toBeNull();
  expect(linkFileRef("data:text/html,hi")).toBeNull();
});

describe("FilesPanel", () => {
  let views: Record<string, FileView | { error: string; status: number }>;
  const requested: string[] = [];

  beforeEach(() => {
    requested.length = 0;
    stubFileViews((path) => {
      requested.push(path);
      return views[path];
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    // The tests set their own on the document, over its prototype's.
    Reflect.deleteProperty(document, "execCommand");
  });

  const open = (path: string, line?: number, endLine?: number, roots: FileRoot[] = []) =>
    render(<FilesPanel wsId="w1" target={{ path, line, endLine }} roots={roots} />);

  it("reads a note's paths as the board does: notes/, ./ from the note, the rest from the session", async () => {
    views = {
      "notes/plan.md": text(
        "/p/notes/plan.md",
        "See `notes/rules.md`, `./steps.md` and `service/src/http.ts`.",
        { ref: "notes/plan.md" },
      ),
      "docs/guide.md": text("/w/docs/guide.md", "See `notes/rules.md`."),
    };
    const follow = async (file: string, i: number) => {
      const { container, unmount } = open(file);
      await waitFor(() =>
        expect(container.querySelector(".file-markdown .file-ref")).not.toBeNull(),
      );
      fireEvent.click(container.querySelectorAll(".file-markdown .file-ref")[i]);
      await waitFor(() => expect(requested.at(-1)).not.toBe(file));
      unmount();
      return requested.at(-1);
    };
    expect(await follow("notes/plan.md", 0)).toBe("/p/notes/rules.md");
    expect(await follow("notes/plan.md", 1)).toBe("/p/notes/steps.md");
    expect(await follow("notes/plan.md", 2)).toBe("service/src/http.ts");
    // In a file of the repository, notes/ is a folder beside it.
    expect(await follow("docs/guide.md", 0)).toBe("/w/docs/notes/rules.md");
  });

  it("quotes a note under its full path, which agents are told", async () => {
    views = {
      "notes/plan.md": text("/p/notes/plan.md", "a\nb\n", {
        size: 3,
        ref: "notes/plan.md",
      }),
    };
    const asked: CodeQuote[] = [];
    const { container, getByText } = render(
      <FilesPanel
        wsId="w1"
        target={{ path: "notes/plan.md" }}
        roots={[]}
        onAsk={(q) => asked.push(q)}
      />,
    );
    await waitFor(() => expect(container.querySelector(".file-markdown")).not.toBeNull());
    fireEvent.click(getByText("Source"));
    selectCode(container);
    fireEvent.click(container.querySelector(".fp-ask")!);
    expect(asked).toEqual([
      { path: "/p/notes/plan.md", lang: "markdown", from: 1, to: 2, text: "a\nb" },
    ]);
    document.getSelection()!.removeAllRanges();
  });

  describe("image previews", () => {
    const blob = new Blob(["image bytes"], { type: "image/png" });
    const raw = "api/file/raw?ws=w1&path=%2Fw%2Fa.png";
    beforeEach(() => {
      views = { "/w/a.png": { kind: "image", path: "/w/a.png", size: blob.size } };
    });

    const pngResponse = () => ({ ok: true, blob: () => Promise.resolve(blob) });
    class Item {
      constructor(readonly data: Record<string, Promise<Blob>>) {}
    }

    function rawResponse(respond: (signal: AbortSignal) => unknown) {
      const fetchMock = vi.mocked(fetch);
      const metadata = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url, init) =>
        typeof url === "string" && url.startsWith("api/file/raw?")
          ? (Promise.resolve(respond(init!.signal!)) as Promise<Response>)
          : metadata(url, init),
      );
      return fetchMock;
    }

    it("waits for one fetch and copies only the original PNG, with no HTML", async () => {
      const response = deferred<{ ok: boolean; blob: () => Promise<Blob> }>();
      const fetchMock = rawResponse(() => response.promise);
      const written = deferred<void>();
      const write = vi.fn((_items: Item[]) => written.promise);
      vi.stubGlobal("ClipboardItem", Item);
      vi.stubGlobal("navigator", { ...navigator, clipboard: { write } });
      const { findByTitle, getByTitle, queryByRole, findByRole } = open("/w/a.png");
      const copy = (await findByTitle("Copy image")) as HTMLButtonElement;
      expect(copy.disabled).toBe(true);
      expect(queryByRole("img")).toBeNull();
      expect(getByTitle("Copy path").textContent).toBe("Copy path");
      response.resolve(pngResponse());
      const preview = await findByRole("img");
      expect(preview.getAttribute("src")).toBe("data:image/png;base64,aW1hZ2UgYnl0ZXM=");
      const download = await findByRole("link", { name: "Download" });
      for (const link of [download, preview.closest("a")]) {
        expect(link?.getAttribute("href")).toBe("api/file/raw?ws=w1&path=%2Fw%2Fa.png&download=1");
        expect(link?.getAttribute("download")).toBe("a.png");
      }
      fireEvent.click(copy);
      expect(write).toHaveBeenCalledTimes(1);
      const [item] = write.mock.calls[0][0];
      expect(Object.keys(item.data)).toEqual(["image/png"]);
      expect(await item.data["image/png"]).toBe(blob);
      expect(copy.textContent).toBe("Copy image");
      await act(() => {
        written.resolve();
        return written.promise;
      });
      expect(copy.textContent).toBe("Copied");
      expect(fetchMock.mock.calls.filter(([url]) => url === raw)).toHaveLength(1);
    });

    it("fetches an oversized image only when the copy action needs its bytes", async () => {
      views["/w/a.png"] = { kind: "image", path: "/w/a.png", size: INLINE_IMAGE_LIMIT + 1 };
      const fetchMock = rawResponse(pngResponse);
      const write = vi.fn(async ([item]: Item[]) =>
        expect(await item.data["image/png"]).toBe(blob),
      );
      vi.stubGlobal("ClipboardItem", Item);
      vi.stubGlobal("navigator", { ...navigator, clipboard: { write } });
      const { findByTitle, findByText } = open("/w/a.png");
      const button = await findByTitle("Copy image");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fireEvent.click(button);
      await findByText("Copied");
      expect(fetchMock.mock.calls.filter(([url]) => url === raw)).toHaveLength(1);
      expect(write).toHaveBeenCalledOnce();
    });

    it("aborts the FileReader when unmounted during data URL conversion", async () => {
      const started = vi.fn();
      const abort = vi.fn();
      class PendingReader {
        onabort?: () => void;
        onloadend?: () => void;
        readAsDataURL() {
          started();
        }
        abort() {
          abort();
          this.onabort?.();
          this.onloadend?.();
        }
      }
      vi.stubGlobal("FileReader", PendingReader);
      rawResponse(pngResponse);
      const { unmount } = open("/w/a.png");
      await waitFor(() => expect(started).toHaveBeenCalledOnce());
      unmount();
      expect(abort).toHaveBeenCalledOnce();
    });

    it.each([
      ["HTTP 401", () => ({ ok: false, status: 401 })],
      [
        "not an image",
        () => ({ ok: true, blob: () => Promise.resolve(new Blob([], { type: "text/html" })) }),
      ],
      ["offline", () => Promise.reject(new Error("offline"))],
    ])("shows a readable error for %s without rendering the raw URL", async (error, respond) => {
      rawResponse(respond);
      const { findByText, queryByRole } = open("/w/a.png");
      await findByText(new RegExp(error));
      expect(queryByRole("img")).toBeNull();
    });

    it("aborts pending image fetches on navigation and unmount", async () => {
      views["/w"] = dir("/w", [{ name: "a.png", dir: false, size: 11 }]);
      const signals: AbortSignal[] = [];
      const first = deferred<unknown>();
      rawResponse((signal) => {
        signals.push(signal);
        return signals.length === 1 ? first.promise : new Promise(() => {});
      });
      const { getByTitle, findByRole, queryByRole, unmount } = open("/w/a.png");
      await waitFor(() => expect(signals).toHaveLength(1));
      fireEvent.click(getByTitle("Parent folder"));
      const entry = await findByRole("button", { name: /a\.png/ });
      expect(signals[0].aborted).toBe(true);
      await act(() => {
        first.resolve(pngResponse());
        return first.promise;
      });
      expect(queryByRole("img")).toBeNull();
      fireEvent.click(entry);
      await waitFor(() => expect(signals).toHaveLength(2));
      expect(queryByRole("img")).toBeNull();
      unmount();
      expect(signals[1].aborted).toBe(true);
    });
  });

  it("describes binary files without trying to render them as text or images", async () => {
    views = { "b.bin": { kind: "binary", path: "/w/b.bin", size: 3000 } };
    const { container, findByText, getByRole } = open("b.bin");
    expect(await findByText(/^Binary file \(2\.9 KB\)/)).toBeTruthy();
    expect(container.querySelector(".code-view, .file-image")).toBeNull();
    expect(getByRole("link", { name: "Raw" })).toBeTruthy();
  });

  it("switches between the project's folders, naming a path outside them", async () => {
    views = {
      "/repo": dir("/repo"),
      "/repo/.worktrees/fix": dir("/repo/.worktrees/fix"),
      "/tmp/x.log": text("/tmp/x.log"),
    };
    const roots = [
      { label: "repo (main)", path: "/repo" },
      { label: "fix (fix/crash)", path: "/repo/.worktrees/fix" },
    ];
    const { container, getByLabelText } = open("/repo", undefined, undefined, roots);
    const select = getByLabelText("Folder") as HTMLSelectElement;
    await waitFor(() => expect(container.querySelector(".dir-view")).not.toBeNull());
    expect(select.value).toBe("/repo");
    fireEvent.change(select, { target: { value: "/repo/.worktrees/fix" } });
    await waitFor(() => expect(requested.at(-1)).toBe("/repo/.worktrees/fix"));
    await waitFor(() => expect(select.value).toBe("/repo/.worktrees/fix"));
    const elsewhere = open("/tmp/x.log", undefined, undefined, roots);
    await waitFor(() => expect(elsewhere.container.querySelector(".code-view")).not.toBeNull());
    const other = elsewhere.getAllByLabelText("Folder").at(-1) as HTMLSelectElement;
    expect(other.value).toBe("");
    expect(other.selectedOptions[0].textContent).toBe("Elsewhere");
  });

  it("shows a markdown file opened at a line as source, with the line marked", async () => {
    views = {
      "docs/plan.md": text("/w/docs/plan.md", "# Plan\n\n- one\n- two\n", { size: 20 }),
    };
    const { container, getByText } = open("docs/plan.md", 3);
    await waitFor(() => expect(container.querySelector(".code-mark")).not.toBeNull());
    fireEvent.click(getByText("Preview"));
    expect(container.querySelector(".file-markdown h1")).not.toBeNull();
  });

  it("goes up from a path the server has not resolved, not to the root", async () => {
    views = {};
    const { container } = open(".");
    await waitFor(() => expect(container.querySelector(".file-error")).not.toBeNull());
    fireEvent.click(container.querySelector('[title="Parent folder"]')!);
    await waitFor(() => expect(requested.at(-1)).toBe(".."));
  });

  it.each([
    [false, "Copy"],
    [true, "Copied"],
  ] as const)(
    "copies over HTTP without the clipboard API (execCommand succeeds: %s)",
    async (success, label) => {
      views = {};
      vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
      const copy = vi.fn(() => {
        expect((document.activeElement as HTMLTextAreaElement).value).toBe("x");
        return success;
      });
      document.execCommand = copy;
      const { container, getByTitle } = open("x");
      await waitFor(() => expect(container.querySelector(".file-error")).not.toBeNull());
      await flushEffects(() => fireEvent.click(getByTitle("Copy path")));
      expect(copy).toHaveBeenCalledWith("copy");
      expect(getByTitle("Copy path").textContent).toBe(label);
    },
  );

  it("navigates and labels Windows drive paths cleanly", async () => {
    const winRoot = "C:\\Users\\me\\yaat";
    const file = "C:\\Users\\me\\yaat\\src\\app.ts";
    const srcDir = "C:\\Users\\me\\yaat\\src";
    views = {
      [file]: text(file),
      [srcDir]: dir(srcDir, [{ name: "app.ts", dir: false, size: 2 }]),
    };
    const roots = fileRoots([
      { cwd: winRoot, git: { branch: "main" } } as unknown as Workspace,
      { cwd: "C:\\Users\\me\\other" } as unknown as Workspace,
    ]);
    expect(roots[0]).toEqual({ label: "yaat (main)", path: winRoot });

    const { container, getByLabelText } = open(file, undefined, undefined, roots);
    await waitFor(() => expect(container.querySelector(".code-view")).not.toBeNull());
    expect((getByLabelText("Folder") as HTMLSelectElement).value).toBe(winRoot);
    expect(container.querySelector(".fp-path")!.textContent).toBe("src/app.ts");

    fireEvent.click(container.querySelector(".fp-up")!);
    await waitFor(() => expect(container.querySelector(".dir-view")).not.toBeNull());
    expect(container.querySelector(".fp-path")!.textContent).toBe("src");

    fireEvent.click(container.querySelector(".dir-entry")!);
    await waitFor(() => expect(container.querySelector(".code-view")).not.toBeNull());
    expect(container.querySelector(".fp-path")!.textContent).toBe("src/app.ts");
  });
});

describe("fileRoots", () => {
  const ws = (id: string, cwd: string, over: Partial<Workspace> = {}): Workspace =>
    ({ id, name: id, cwd, agents: [], messages: [], createdAt: 0, ...over }) as Workspace;

  it("lists each live session's folder once, with its branch", () => {
    expect(
      fileRoots([
        ws("lead", "/repo", { git: { branch: "main" } as Workspace["git"] }),
        ws("w1", "/repo"),
        ws("w2", "/repo/.worktrees/fix", { git: { branch: "fix/crash" } as Workspace["git"] }),
        ws("old", "/repo/.worktrees/old", { archivedAt: 1 }),
      ]),
    ).toEqual([
      { label: "repo (main)", path: "/repo" },
      { label: "fix (fix/crash)", path: "/repo/.worktrees/fix" },
    ]);
  });
});

describe("file references in replies", () => {
  const md = (text: string, open?: (r: string) => void) =>
    render(
      <FileOpenContext.Provider value={open ?? null}>
        <MdBlock>{text}</MdBlock>
      </FileOpenContext.Provider>,
    );

  function openRefs(markdown: string) {
    const open = vi.fn<(ref: string) => void>();
    const { container, unmount } = md(markdown, open);
    for (const ref of container.querySelectorAll(".file-ref")) fireEvent.click(ref);
    unmount();
    return open.mock.calls.flat();
  }

  it("opens Codex desktop paths with lines, including spaces and backslashes", () => {
    expect(
      openRefs(
        "[uri](file:///C:/Users/me/Desktop/report.md#L3-L9) " +
          "[spaced](<C:\\Users\\John Doe\\Desktop\\报告.md#L5>)",
      ),
    ).toEqual(["C:/Users/me/Desktop/report.md#L3-L9", "C:\\Users\\John Doe\\Desktop\\报告.md#L5"]);
  });

  it("opens code inside a link once, as the link", () => {
    expect(openRefs("[`src/a.ts`](https://github.com/o/r/blob/main/src/a.ts#L3)")).toEqual([]);
    expect(openRefs("[`src/a.ts`](src/a.ts:12)")).toEqual(["src/a.ts:12"]);
  });

  it("stays plain text where there is no workspace to open it in", () => {
    const { container } = md("Fixed in `service/src/index.ts:1182`.");
    expect(container.querySelector(".file-ref")).toBeNull();
  });
});

it("reserves icon geometry while the filename dictionary loads", async () => {
  const { container, rerender } = render(<FileIcon name="src/example.ts" />);
  const icon = container.querySelector("img")!;
  expect([icon.width, icon.height]).toEqual([16, 16]);
  await waitFor(() => expect(icon.src).toMatch(/file_type_typescript\.svg$/));
  rerender(<FileIcon name="Android" dir />);
  expect(icon.src).toMatch(/folder_type_android\.svg$/);
});
