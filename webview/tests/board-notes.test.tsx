import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, screen, within, waitFor } from "@testing-library/react";
import type { IssueModules } from "../src/state/useServer";
import { flushEffects } from "./helpers/appTestKit";
import { boardProject, renderBoard } from "./helpers/board";
import { objective as o } from "./helpers/fixtures";

const project = boardProject([
  o("release/docs", {
    title: "Docs truth",
    context:
      "清单在 notes/release/docs-truth.md。代码见 src/server/a.cpp:12。不是 `/repo/clice-old/a.cpp` 或 `../repro/b.cpp`。",
    dependsOn: ["release/other"],
  }),
  o("release/other", { title: "Other, see notes/ideas.md" }),
]);

const noteDir = (path: string, folders: string[], files: string[]) => ({
  kind: "dir",
  path: `/data/${path}`,
  truncated: false,
  entries: [
    ...folders.map((name) => ({ name, dir: true, size: 0 })),
    ...files.map((name) => ({ name, dir: false, size: 10 })),
  ],
});
const textFile = (path: string, content: string, ref?: string) => ({
  kind: "text",
  path,
  size: content.length,
  content,
  ref,
  truncated: false,
});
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
  "rules/cli.md": textFile(cliFile, "# CLI rules\n", "notes/rules/cli.md"),
  "src/server/a.cpp": textFile("/repo/clice/src/server/a.cpp", "int a;\nint b;\n"),
};
let files: Record<string, { kind: string }>;

let requests: string[];
let opens: Array<Record<string, unknown>>;
let editorAvailable: boolean;
let notesDenied: boolean;

const reply = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

function delayEditorOpen() {
  const gates: Array<() => void> = [];
  const real = fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    url === "api/open"
      ? new Promise<Response>((resolve) =>
          gates.push(() => resolve(reply(503, { error: "VS Code did not answer" }))),
        )
      : real(url, init),
  );
  return gates;
}

beforeEach(() => {
  requests = [];
  opens = [];
  editorAvailable = true;
  notesDenied = false;
  files = { ...FILES };
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      requests.push(url);
      if (url === "api/open") {
        const body = JSON.parse(init?.body as string) as { path: string };
        opens.push(body);
        return editorAvailable
          ? reply(200, { opened: body.path })
          : reply(503, { error: "No VS Code window is connected" });
      }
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

function board(ua?: string, issues?: IssueModules) {
  if (ua) vi.stubGlobal("navigator", { ...navigator, userAgent: ua });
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
const VSCODE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Code/1.140.0 Chrome/138.0.7204.251 Electron/37.6.0 Safari/537.36";

const featureIssues = (text: string): IssueModules => [
  {
    id: "features",
    title: "Features",
    objectives: [],
    groups: [],
    updatedAt: 0,
    issues: [{ id: "10-01#1", state: "open", tags: [], text, objectives: [] }],
  },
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
    expect(opens).toEqual([]);
  });

  it("opens it in VS Code from VS Code's browser, and on the board when VS Code is not there", async () => {
    const { container } = board(VSCODE_UA);
    const detail = objective(container);
    fireEvent.click(within(detail).getByText("src/server/a.cpp:12"));
    await waitFor(() =>
      expect(opens).toEqual([{ project: "p1", path: "src/server/a.cpp", line: 12 }]),
    );
    expect(pressed("Objectives")).toBe("true");

    editorAvailable = false;
    fireEvent.click(within(detail).getByText("notes/release/docs-truth.md"));
    const shown = await preview();
    expect(
      within(shown).getByText("No VS Code window is connected: the file is shown here instead."),
    ).toBeTruthy();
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
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    await screen.findByText("Permission denied");
  });

  it("closes the file with Escape, back where it was opened from", async () => {
    const { container } = board();
    const detail = objective(container);
    detail.scrollTop = 500;
    fireEvent.click(within(detail).getByText("notes/release/docs-truth.md"));
    await preview();
    // A link in the note keeps the way back.
    fireEvent.click(await screen.findByText("the ideas"));
    await screen.findByRole("heading", { name: "Ideas" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(container.querySelector(".bn-preview")).toBeNull();
    expect(screen.getByRole("complementary", { name: "Docs truth" }).scrollTop).toBe(500);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "Docs truth" })).toBeNull();
    expect(container.querySelector(".board-page")).not.toBeNull();
  });

  it("shows the file clicked last when VS Code answers out of order", async () => {
    const gates = delayEditorOpen();
    const { container } = board(VSCODE_UA);
    const detail = objective(container);
    fireEvent.click(within(detail).getByText("notes/release/docs-truth.md"));
    fireEvent.click(within(detail).getByText("src/server/a.cpp:12"));
    await waitFor(() => expect(gates).toHaveLength(2));
    gates[1]();
    const shown = await preview();
    expect(shown.getAttribute("aria-label")).toBe("a.cpp");
    await flushEffects(gates[0]);
    expect((await preview()).getAttribute("aria-label")).toBe("a.cpp");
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
    expect(document.querySelector(".bn-item.selected")!.getAttribute("title")).toBe(
      "notes/rules/cli.md",
    );
    fireEvent.click(await within(cli()).findByText("the engine"));
    await waitFor(() =>
      expect(requests.at(-1)).toBe(
        `api/file?project=p1&path=${encodeURIComponent("notes/rules/engine.md")}`,
      ),
    );
  });

  it("drops VS Code's late answer once the user went on", async () => {
    const gates = delayEditorOpen();
    const { container } = board(VSCODE_UA);
    fireEvent.click(within(objective(container)).getByText("src/server/a.cpp:12"));
    await waitFor(() => expect(gates).toHaveLength(1));
    escape();
    await flushEffects(gates[0]);
    expect(container.querySelector(".bn-preview")).toBeNull();
    expect(pressed("Objectives")).toBe("true");
  });

  it("links the issues a note names", async () => {
    setIdeas("See 10-01#1.");
    board(undefined, featureIssues("Hover breaks"));
    fireEvent.click(await within(await openIdeas()).findByText("10-01#1"));
    expect(pressed(/^Issues/)).toBe("true");
  });
});
