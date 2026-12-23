import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, screen, within, waitFor } from "@testing-library/react";
import type { IssueModules } from "../src/domain/client";
import { boardProject, issue, issueModule, renderBoard } from "./helpers/board";
import { objective as o } from "./helpers/fixtures";
import { directory, textFile } from "./helpers/fileFixtures";

const project = boardProject([
  o("release/docs", {
    title: "Docs truth",
    context:
      "清单在 notes/release/docs-truth.md。代码见 src/server/a.cpp:12。不是 `/repo/clice-old/a.cpp` 或 `../repro/b.cpp`。",
    dependsOn: ["release/other"],
  }),
  o("release/other", { title: "Other, see notes/ideas.md" }),
]);

const noteDir = (path: string, folders: string[], files: string[]) =>
  directory(`/data/${path}`, [
    ...folders.map((name) => ({ name, dir: true, size: 0 })),
    ...files.map((name) => ({ name, dir: false, size: 10 })),
  ]);
const ideas = textFile("/data/notes/ideas.md", "# Ideas\n");
const cliFile = "/data/notes/rules/cli.md";
const FILES = {
  notes: noteDir("notes", ["release", "rules"], ["ideas.md"]),
  "notes/release": noteDir("notes/release", [], ["docs-truth.md"]),
  "notes/rules": noteDir("notes/rules", [], ["cli.md"]),
  "notes/release/docs-truth.md": textFile(
    "/data/notes/release/docs-truth.md",
    "# Docs truth\n\nSee [the ideas](../ideas.md) and cli/format.md.\n",
  ),
  "notes/ideas.md": ideas,
  "notes/rules/cli.md": textFile(cliFile, "# CLI rules\n\nSee [the engine](./engine.md).\n"),
  "rules/cli.md": textFile(cliFile, "# CLI rules\n", { ref: "notes/rules/cli.md" }),
  "src/server/a.cpp": textFile("/repo/clice/src/server/a.cpp", "int a;\nint b;\n"),
};
let files: Record<string, { kind: string }>;

let requests: string[];
let notesDenied: boolean;

const reply = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  requests = [];
  notesDenied = false;
  files = { ...FILES };
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      requests.push(url);
      const q = new URL(url, "http://x").searchParams;
      const path = (q.get("path") ?? "").replace(/\/$/, "");
      if (path === "notes" && notesDenied) return reply(403, { error: "Permission denied" });
      if (path === "cli/format.md") {
        return reply(404, {
          error: "No such file or directory",
          candidates: ["docs/en/cli/format.md", "notes/rules/cli.md"],
        });
      }
      const body = q.get("project") === "p1" ? files[path] : undefined;
      return body ? reply(200, body) : reply(404, { error: "No such file or directory" });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function board(issues?: IssueModules) {
  return renderBoard(project, { issues });
}
const objective = (container: HTMLElement) => {
  fireEvent.click(container.querySelector('[data-objective="release/docs"]')!);
  return screen.getByRole("complementary", { name: "Docs truth" });
};
const preview = () => screen.findByRole("region", { name: /\.(md|cpp)$/ });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const pressed = (name: string | RegExp) => button(name).getAttribute("aria-pressed");
const escape = () => fireEvent.keyDown(document.body, { key: "Escape" });
async function openIdeas() {
  fireEvent.click(button("Notes"));
  fireEvent.click(await screen.findByRole("treeitem", { name: /ideas\.md/ }));
  return preview();
}
const setIdeas = (line: string) =>
  Object.assign(files, {
    "notes/ideas.md": { ...ideas, content: `${ideas.content}\n${line}\n` },
  });
const featureIssues = (text: string) => [
  issueModule("features", { title: "Features", issues: [issue("10-01#1", { text })] }),
];

describe("the notes view", () => {
  it("opens a scoped objective path at its line, leaving out-of-root paths as text", async () => {
    const { container } = board();
    const detail = objective(container);
    const refs = [...detail.querySelectorAll(".file-ref")].map((e) => e.textContent);
    expect(refs).toEqual(["notes/release/docs-truth.md", "src/server/a.cpp:12"]);
    // A button holds no link: the dependency's title stays text.
    expect(detail.querySelector(".bp-ref .file-ref")).toBeNull();

    fireEvent.click(within(detail).getByText("src/server/a.cpp:12"));
    const shown = await preview();
    await waitFor(() => expect(shown.textContent).toContain("int b;"));
    expect(pressed("Notes")).toBe("true");
    expect(container.querySelector(".code-mark")).not.toBeNull();
  });

  it("offers what a path not there may have meant", async () => {
    const { container } = board();
    fireEvent.click(within(objective(container)).getByText("notes/release/docs-truth.md"));
    fireEvent.click(await within(await preview()).findByText("cli/format.md"));
    const missing = await screen.findByRole("region", { name: "format.md" });
    const choices = await within(missing).findByLabelText("Did you mean");
    fireEvent.click(within(choices).getByText("notes/rules/cli.md"));
    await screen.findByRole("heading", { name: "CLI rules" });
  });

  it("tells a failed listing of the notes from no notes", async () => {
    notesDenied = true;
    board();
    fireEvent.click(button("Notes"));
    await screen.findByText("Permission denied");
  });

  it("closes the file with Escape, back where it was opened from", async () => {
    const { container } = board();
    const detail = objective(container);
    fireEvent.click(within(detail).getByText("notes/release/docs-truth.md"));
    await preview();
    // A link in the note keeps the way back.
    fireEvent.click(await screen.findByText("the ideas"));
    await screen.findByRole("heading", { name: "Ideas" });
    escape();
    expect(container.querySelector(".bn-preview")).toBeNull();
    expect(screen.getByRole("complementary", { name: "Docs truth" })).toBeTruthy();
    escape();
    expect(screen.queryByRole("complementary", { name: "Docs truth" })).toBeNull();
    expect(container.querySelector(".board-page")).not.toBeNull();
  });

  it("takes a file found under another path for that path, in the tree and its links", async () => {
    setIdeas("See rules/cli.md.");
    board();
    fireEvent.click(await within(await openIdeas()).findByText("rules/cli.md"));
    // The resolved path drives both the tree selection and subsequent links.
    const cli = () => screen.getByRole("region", { name: "cli.md" });
    await waitFor(() =>
      expect(cli().querySelector(".bn-path")!.textContent).toBe("notes/rules/cli.md"),
    );
    const selected = document.querySelector<HTMLElement>(".bn-item.selected")!;
    expect(selected.title).toBe("notes/rules/cli.md");
    expect(selected.style.getPropertyValue("--depth")).toBe("1");
    fireEvent.click(await within(cli()).findByText("the engine"));
    await waitFor(() =>
      expect(requests.at(-1)).toBe(
        `api/file?project=p1&path=${encodeURIComponent("notes/rules/engine.md")}`,
      ),
    );
  });

  it("links the issues a note names", async () => {
    setIdeas("See 10-01#1.");
    board(featureIssues("Hover breaks"));
    fireEvent.click(await within(await openIdeas()).findByText("10-01#1"));
    expect(pressed(/^Issues/)).toBe("true");
  });
});
