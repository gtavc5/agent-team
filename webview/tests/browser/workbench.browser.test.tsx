import { fireEvent, render, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { cdp, page, userEvent, type Locator } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { DiagramCache, DiagramCacheContext, DiagramCacheScope } from "../../src/chat/diagramCache";
import { MdBlock } from "../../src/chat/markdown";
import { TranscriptChoiceScope } from "../../src/chat/transcriptChoices";
import type { UiDialogRequest } from "../../src/domain/client";
import { SidePanel } from "../../src/panels/SidePanel";
import { AddAgentDialog, CreateWorkspaceDialog } from "../../src/workspace/dialogs";
import { UiDialogModal } from "../../src/workspace/UiDialogModal";
import { initFrame } from "../fakeSocket";
import { agentsActions, renderAgents } from "../helpers/agentsPanel";
import {
  button,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { deferred } from "../helpers/deferred";
import { changesAt, diffFile, directory, jsonReply } from "../helpers/fileFixtures";
import { agent, objective, project, workspace } from "../helpers/fixtures";
import "../../src/styles.css";

const noop = () => {};
const longText = "A long name that must not push other controls off the edge ".repeat(8).trim();
const focused = (locator: ReturnType<typeof button>) => expect.element(locator).toHaveFocus();
const escape = () => userEvent.keyboard("{Escape}");
const originalTheme = document.documentElement.getAttribute("data-theme");

afterEach(() => {
  cleanupSocketApp();
  if (originalTheme !== null) document.documentElement.setAttribute("data-theme", originalTheme);
});

const imageName = "a-wide-workbench-image-with-a-long-filename.svg";
const imageBytes = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="240">
  <script>console.error('workbench SVG must be an inert image')</script>
  <rect width="960" height="240" fill="red"/>
</svg>`;

function stubWorkbenchFiles() {
  const rawReplies: Array<() => void> = [];
  const changesReply = deferred<Response>();
  const fetch = vi.fn(async (input: string) => {
    const url = new URL(input, "http://workbench.test/");
    const path = url.searchParams.get("path");
    if (url.pathname === "/api/diff") return changesReply.promise;
    if (url.pathname === "/api/diff/file")
      return Response.json(diffFile(path ?? "src/a.ts", "@@ -1 +1 @@\n-old\n+new\n"));
    if (url.pathname === "/api/file/raw" && path?.endsWith(`/${imageName}`)) {
      await new Promise<void>((resolve) => rawReplies.push(resolve));
      return new Response(imageBytes, { headers: { "Content-Type": "image/svg+xml" } });
    }
    if (url.pathname === "/api/file") {
      if (path === "." || path === "notes") {
        return Response.json(
          directory(path === "." ? "/repo" : "notes", [
            { name: imageName, dir: false, size: imageBytes.length },
          ]),
        );
      }
      if (path?.endsWith(`/${imageName}`)) {
        return Response.json({ kind: "image", path, size: imageBytes.length });
      }
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, rawReplies, changesReply };
}

it("opens Files, Changes, Board, and Notes previews with native clipboard, inert SVG, and keyboard focus", async () => {
  await themedViewport(1280, 840, "light");
  const { fetch, rawReplies, changesReply } = stubWorkbenchFiles();
  const browser = cdp();
  const { targetInfo } = await browser.send("Target.getTargetInfo");
  const setClipboardPermission = (
    name: "clipboard-read" | "clipboard-write",
    setting: "granted" | "denied" | "prompt",
  ) =>
    browser.send("Browser.setPermission", {
      permission: { name },
      origin: window.location.origin,
      browserContextId: targetInfo.browserContextId,
      setting,
    });
  onTestFinished(async () => {
    await setClipboardPermission("clipboard-read", "prompt");
    await setClipboardPermission("clipboard-write", "prompt");
  });
  await setClipboardPermission("clipboard-read", "granted");
  await setClipboardPermission("clipboard-write", "granted");
  const consoleError = vi.spyOn(console, "error");
  const objectives = [
    objective("core/priority", {
      title: "Priority clarity",
      dependsOn: ["core/done"],
      sessions: ["lead"],
    }),
    objective("core/done", { title: "Completed work", status: "done" }),
  ];
  const projectLink = { projectId: "p", role: "lead" } as const;
  const agents = [
    agent("a"),
    agent("b", { name: longText, model: `p/${longText}`, isDefault: false }),
  ];
  const lead = workspace("lead", { name: longText, agents, projectLink });
  const boardProject = project("p", { name: "Workbench", objectives });

  const { sock } = mountSocketApp(lead.id, initFrame([lead], { projects: [boardProject] }));
  socketReceiver(sock).historyPage(lead.id, [], { hasMore: false });

  const filesRail = page.getByRole("button", { name: "Files", exact: true });
  await filesRail.click();
  const files = page.getByRole("complementary", { name: "Files", exact: true });
  await expect.element(files).toHaveFocus();
  const entry = files.getByRole("button", { name: imageName, exact: false });
  await expect.element(entry).toBeVisible();
  await entry.click();
  await checkImage(files, 0);

  const pathCopy = files.getByRole("button", { name: "Copy path" });
  await pathCopy.click();
  const copiedPath = files.getByRole("button", { name: "Copied", exact: true });
  await expect.element(copiedPath).toBeVisible();
  expect(await navigator.clipboard.readText()).toBe(`/repo/${imageName}`);
  (copiedPath.element() as HTMLElement).focus();
  await userEvent.tab();
  await expect.element(files.getByTitle("Copy image")).toHaveFocus();
  await expect
    .element(files.getByRole("link", { name: "Raw" }))
    .toHaveAttribute("rel", "noopener noreferrer");
  await escape();
  await expect.element(files).not.toBeInTheDocument();

  await button("Changes").click();
  const changes = page.getByRole("complementary", { name: "Changes", exact: true });
  await expect.element(changes).toBeVisible();
  await expect
    .element(changes.getByRole("status", { name: "Loading changes" }))
    .toBeInTheDocument();
  const diffFileRow = { path: "src/a.ts", status: "modified", added: 1, removed: 7 } as const;
  changesReply.resolve(jsonReply(changesAt("/repo", [diffFileRow])));
  const changesPanel = get(".files-panel", changes.element());
  await expect.poll(() => changesPanel.querySelector(".changes-head")).not.toBeNull();
  expect(get(".fp-bar .change-count", changesPanel).textContent).toContain("−7");
  fireEvent.click(get(".change-entry", changesPanel));
  await expect.poll(() => changesPanel.querySelector(".diff-view")).not.toBeNull();

  await changes.getByRole("button", { name: "Copy path" }).click();
  await expect.element(changes.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await navigator.clipboard.readText()).toBe("/repo/src/a.ts");
  await escape();
  await expect.element(changes).not.toBeInTheDocument();

  const boardRail = page.getByRole("button", { name: "Objectives of Workbench" });
  // Establish keyboard focus before opening so Escape checks focus restoration.
  (boardRail.element() as HTMLElement).focus();
  await focused(boardRail);
  await boardRail.click();
  const board = page.getByRole("dialog", { name: "Workbench objectives" });
  await expect.element(board).toBeVisible();
  const linked = board.getByRole("complementary", { name: "Priority clarity" });
  await expect.element(linked).toBeVisible();
  await escape();
  await expect.element(linked).not.toBeInTheDocument();

  const first = board.getByTitle("Rename");
  const last = board.getByRole("button", { name: /Priority clarity/ });
  (last.element() as HTMLElement).focus();
  await focused(last);
  await userEvent.tab();
  await expect.element(first).toHaveFocus();
  await userEvent.tab({ shift: true });
  await expect.element(last).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const dependency = board.getByRole("button", { name: "Completed work" });
  (dependency.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const detail = board.getByRole("complementary", { name: "Completed work" });
  await focused(detail);
  await userEvent.tab();
  await focused(button("Close details", board));
  await escape();

  await board.getByRole("button", { name: "Notes" }).click();
  const notes = page.getByRole("dialog", { name: "Workbench notes" });
  await notes.getByRole("treeitem", { name: imageName }).click();
  const note = notes.getByRole("region", { name: imageName });
  await checkImage(note, 1);
  await setClipboardPermission("clipboard-read", "denied");
  await setClipboardPermission("clipboard-write", "denied");
  await note.getByTitle("Copy image").click();
  await expect.element(note.getByRole("button", { name: "Copy failed" })).toBeVisible();
  expect(consoleError).not.toHaveBeenCalledWith("workbench SVG must be an inert image");
  expect(
    fetch.mock.calls.map(([url]) => url).filter((url) => url.startsWith("api/file/raw")),
  ).toEqual([expect.stringContaining("ws=lead"), expect.stringContaining("project=p")]);

  await escape();
  await expect.element(note).not.toBeInTheDocument();
  await expect.element(notes.getByRole("treeitem", { name: imageName })).toBeVisible();
  await notes.getByRole("button", { name: "Objectives" }).click();
  const projectActions = board.getByRole("button", { name: "Project actions" });
  await projectActions.click();
  await board.getByRole("button", { name: "Seal project" }).click();
  const confirm = page.getByRole("dialog", { name: "Seal project" });
  await expect.element(confirm.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.tab({ shift: true });
  await expect.element(confirm.getByRole("button", { name: "Seal project" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(projectActions).toHaveFocus();
  expect(sock.frames().some((frame) => frame.type === "seal_project")).toBe(false);
  await userEvent.keyboard("{Escape}");
  await expect.element(boardRail).toHaveFocus();
  await expect.element(board).not.toBeInTheDocument();
  await boardRail.click();
  await expect.element(linked).toBeVisible();
  await board.getByRole("button", { name: longText, exact: true }).click();
  await expect.element(board).not.toBeInTheDocument();
  await expect.element(filesRail).toBeVisible();

  async function checkImage(within: Locator, rawIndex: number) {
    const copy = within.getByTitle("Copy image");
    await expect.element(copy).toBeDisabled();
    await expect.poll(() => rawReplies.length).toBe(rawIndex + 1);
    rawReplies[rawIndex]();
    await expect.element(copy).toBeEnabled();
    const img = within.getByRole("img").element() as HTMLImageElement;
    const download = within
      .getByRole("link", { name: "Download", exact: true })
      .element() as HTMLAnchorElement;
    expect(download.download).toBe(imageName);
    expect(new URL(download.href).searchParams.get("download")).toBe("1");
    expect(img.closest("a")).toBeNull();
    await img.decode();
    expect(img.src).toMatch(/^data:image\/svg\+xml;/);
    expect(img.naturalWidth).toBe(960);
    expect(within.element().querySelector(".file-image svg, .file-image script")).toBeNull();
  }
});

function DialogOpener({ children }: { children: (dismiss: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open dialog</button>
      {open && children(() => setOpen(false))}
    </>
  );
}

const request = (workspaceId = "lead"): UiDialogRequest => ({
  requestId: "request-1",
  workspaceId,
  agentId: "a",
  processGeneration: 3,
  method: "select",
  title: "Permission needed",
  message: "Choose how to continue.",
  options: ["Allow", "Deny"],
  timeoutMs: 60_000,
  createdAt: Date.now(),
  expiresAt: Date.now() + 60_000,
});

it.each(["New Session", "Add Agent", "Permission needed"] as const)(
  "returns focus after using %s",
  async (name) => {
    await themedViewport(1280, 760, "light");
    render(
      <DialogOpener>
        {(dismiss) => {
          if (name === "New Session")
            return (
              <CreateWorkspaceDialog
                hosts={[]}
                initialPath="/repo/"
                projectFolders={["/repo"]}
                dirSuggestions={{
                  prefix: "/repo/",
                  dirs: [
                    "/repo/docs/",
                    ...Array.from({ length: 16 }, (_, i) => `/repo/lib${i}/`),
                    "/repo/src/",
                  ],
                }}
                onListDirs={noop}
                onCreate={noop}
                onClose={dismiss}
              />
            );
          if (name === "Add Agent")
            return (
              <AddAgentDialog
                presets={["Laffey", "Allen", "Perseus", "Shorekeeper", "Ayanami"].map((preset) => ({
                  name: preset,
                  avatar: preset[0],
                  color: "#d8a0d8",
                }))}
                models={[{ id: "pi/model", label: "Model", backend: "pi" }]}
                onAdd={noop}
                onClose={dismiss}
              />
            );
          return (
            <UiDialogModal
              onDraftChange={vi.fn()}
              dialog={request()}
              onRespond={() => {
                dismiss();
                return true;
              }}
            />
          );
        }}
      </DialogOpener>,
    );
    const opener = page.getByRole("button", { name: "Open dialog" });
    await opener.click();
    const dialog = page.getByRole("dialog", { name });

    if (name === "New Session") {
      const field = dialog.getByRole("textbox", { name: "Name" });
      const path = dialog.getByRole("combobox", { name: "Directory path" });
      await expect.element(field).toHaveFocus();
      await userEvent.tab();
      await expect.element(path).toHaveFocus();
      await expect.element(dialog.getByRole("listbox")).toBeVisible();
      await userEvent.tab({ shift: true });
      await expect.element(field).toHaveFocus();
      await userEvent.tab();
      await userEvent.tab();
      await expect.element(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
      await userEvent.tab({ shift: true });
      await userEvent.keyboard("{ArrowUp}");
      await expect
        .element(dialog.getByRole("option", { selected: true }))
        .toHaveTextContent("/repo/src/");
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog.getByRole("listbox")).not.toBeInTheDocument();
      await expect.element(path).toHaveFocus();
      await userEvent.tab({ shift: true });
      await userEvent.tab();
      await userEvent.keyboard("{ArrowDown}{Enter}");
      await expect.element(path).toHaveValue("/repo/docs/");
      await userEvent.keyboard("{Enter}");
    } else if (name === "Add Agent") {
      const field = dialog.getByRole("textbox", { name: "Name (or use preset)" });
      await expect.element(field).toHaveFocus();
      const ayanami = button("Ayanami", dialog);
      await userEvent.tab({ shift: true });
      await focused(ayanami);
      await userEvent.keyboard(" ");
      await expect.element(ayanami).toHaveAttribute("aria-pressed", "true");
      await userEvent.tab();
      await userEvent.keyboard("{Enter}");
    } else {
      const allow = dialog.getByRole("button", { name: "Allow" });
      const deny = dialog.getByRole("button", { name: "Deny" });
      await expect.element(allow).toHaveFocus();
      await userEvent.tab();
      await expect.element(deny).toHaveFocus();
      await deny.click();
    }
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();
  },
);

it("keeps the preview in front of Files through zoom, reset and Escape", async () => {
  await themedViewport(1280, 800, "dark");
  function Files() {
    const [open, setOpen] = useState(true);
    return (
      open && (
        <SidePanel
          title="Files"
          maximized={false}
          width={null}
          onWidth={noop}
          onMaximize={noop}
          onClose={() => setOpen(false)}
        >
          <MdBlock>{`![Drawing](data:image/svg+xml,${encodeURIComponent(imageBytes)})`}</MdBlock>
        </SidePanel>
      )
    );
  }
  render(<Files />);
  const opener = button("Drawing");
  await opener.click();
  const modal = page.getByRole("dialog");
  await expect.element(modal).toHaveAttribute("aria-modal", "true");
  expect(modal.element().closest("[data-ui-busy]")).toBeTruthy();
  await button("Zoom in", modal).click();
  await expect.element(button("Reset zoom", modal)).toHaveTextContent("125%");
  await button("Reset zoom", modal).click();
  await expect.element(button("Reset zoom", modal)).toHaveTextContent("100%");
  await escape();
  await expect.element(modal).not.toBeInTheDocument();
  await focused(opener);
  await escape();
  await expect.element(page.getByRole("complementary")).not.toBeInTheDocument();
});

it("retains a usable original link when the browser cannot decode a preview", async () => {
  await themedViewport(1280, 800, "light");
  const src = "data:image/png;base64,AAAA";
  render(<MdBlock>{`![Broken](${src})`}</MdBlock>);
  await expect.element(page.getByRole("img")).not.toBeInTheDocument();
  await button(/Broken/).click();
  const modal = page.getByRole("dialog");
  await expect.element(button("Zoom in", modal)).toBeDisabled();
  await expect.element(modal.getByRole("link", { name: "Download" })).toHaveAttribute("href", src);
  fireEvent.click(get(".lightbox-stage", modal.element()));
  await expect.element(modal).not.toBeInTheDocument();
});

function DiagramMessage({ children }: { children: ReactNode }) {
  return (
    <div className="messages">
      <div className="message">
        <div className="message-body">
          <div className="message-content">{children}</div>
        </div>
      </div>
    </div>
  );
}

const fence = (language: string, source: string) => `\`\`\`${language}\n${source}\n\`\`\``;

const renderedDiagram = (container: HTMLElement) =>
  waitFor(
    () => {
      const node = container.querySelector(".diagram-preview svg");
      expect(node).not.toBeNull();
      return node!;
    },
    { timeout: 15_000 },
  );

it.each([
  {
    language: "graphviz",
    source: 'digraph G { a [label="Start"]; a -> b [label="next"]; }',
  },
  {
    language: "mermaid",
    source: `flowchart LR\n${Array.from({ length: 9 }, (_, i) => `N${i}[${i ? `Node ${i}` : "Start"}]`).join(" --> ")}`,
  },
])(
  "renders $language diagrams and toggles back to source code",
  { timeout: 25_000 },
  async ({ language, source }) => {
    await themedViewport(1280, 844, "light");
    const cache = new DiagramCache();
    const request = cache.request.bind(cache);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(cache, "request").mockImplementation((key, spec, receive) =>
      request(key, spec, (answer) => void gate.then(() => receive(answer))),
    );
    const { container } = render(
      <DiagramCacheContext.Provider value={cache}>
        <DiagramMessage>
          <MdBlock>{`Before.\n\n${fence(language, source)}\n\nAfter.`}</MdBlock>
        </DiagramMessage>
      </DiagramCacheContext.Provider>,
    );
    const pre = get("pre", container);
    const toggle = page.getByRole("button", { name: "Preview diagram" });
    try {
      await toggle.click();
      await expect.element(page.getByRole("status")).toHaveTextContent("Rendering diagram…");
      expect(pre.hidden).toBe(false);
    } finally {
      release();
    }
    const svg = await renderedDiagram(container);
    expect(svg.textContent).toContain("Start");
    expect(pre.hidden).toBe(true);

    await page.getByRole("button", { name: "Show code" }).click();
    expect(pre.hidden).toBe(false);
    expect(pre.textContent).toContain(source);
  },
);

it(
  "keeps rendered Mermaid inert and blocks image nodes before requesting their source",
  { timeout: 25_000 },
  async () => {
    await themedViewport(1280, 840, "light");
    const session = cdp();
    const requests: string[] = [];
    const onPaused = (event: { requestId: string; request: { url: string } }) => {
      requests.push(event.request.url);
      void session.send("Fetch.failRequest", {
        requestId: event.requestId,
        errorReason: "Aborted",
      });
    };
    const consoleError = vi.spyOn(console, "error");
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*workbench-diagram.svg" }] });
    session.on("Fetch.requestPaused", onPaused);
    try {
      const url = "https://example.test/workbench-diagram.svg";
      const marker = "workbench diagram must not run script";
      const label = `A["<script>console.error('${marker}')</script><img src='${url}'>Safe"] --> B`;
      const { container } = render(
        <DiagramMessage>
          <MdBlock>{fence("mermaid", `flowchart TD\n${label}`)}</MdBlock>
          <MdBlock>
            {fence("mermaid", `flowchart TD\nA@{img: "${url}", label: "External"}`)}
          </MdBlock>
        </DiagramMessage>,
      );
      const toggles = page.getByRole("button", { name: "Preview diagram" });
      await toggles.last().click();
      await toggles.first().click();
      await expect.element(page.getByText(/Image nodes are disabled/)).toBeVisible();
      const svg = await renderedDiagram(container);
      expect(svg.textContent).toContain("Safe");
      expect(svg.querySelector("script, foreignObject, image, use, a")).toBeNull();
      expect(get(".code-block:has(+ .diagram-preview-error) pre", container).hidden).toBe(false);
      await nextPaint();
      expect(consoleError).not.toHaveBeenCalledWith(marker);
      expect(requests).toEqual([]);
    } finally {
      session.off("Fetch.requestPaused", onPaused);
      await session.send("Fetch.disable");
    }
  },
);

it(
  "keeps Mermaid marker IDs separate across diagrams on the same page",
  { timeout: 25_000 },
  async () => {
    await themedViewport(1280, 844, "light");
    const choices = new Map();
    const source = fence(
      "mermaid",
      "---\nconfig:\n  layout: elk\n---\nflowchart LR\nA[Start] --> B[Finish]",
    );
    const { container } = render(
      <DiagramCacheScope workspaceId="w">
        <DiagramMessage>
          {["a", "b"].map((id) => (
            <TranscriptChoiceScope key={id} id={id} choices={choices}>
              <MdBlock>{source}</MdBlock>
            </TranscriptChoiceScope>
          ))}
        </DiagramMessage>
      </DiagramCacheScope>,
    );
    const previews = () => [
      ...container.querySelectorAll<HTMLElement>(".diagram-preview:has(svg)"),
    ];
    for (const btn of page.getByRole("button", { name: "Preview diagram" }).elements())
      fireEvent.click(btn);
    await expect.poll(() => previews().length).toBe(2);
    const markerIds = (preview: HTMLElement) =>
      [...preview.querySelectorAll("marker[id]")].map((el) => el.id);
    const first = markerIds(previews()[0]);
    expect(first.length).toBeGreaterThan(0);
    expect(markerIds(previews()[1]).filter((id) => first.includes(id))).toEqual([]);
    for (const id of first) expect(document.querySelectorAll(`#${CSS.escape(id)}`)).toHaveLength(1);
  },
);

it("lets Escape close a confirmation immediately after the Actions popover hides", async () => {
  await themedViewport(1280, 840, "light");
  const lead = agent("a", { name: "Alpha" });
  renderAgents([workspace("lead", { agents: [lead] })], { actions: agentsActions({}, () => noop) });
  const trigger = button("Actions for Alpha");
  await trigger.click();
  const clear = button("Clear Alpha's context");
  await expect.element(clear).toHaveFocus();

  // The menu action calls hidePopover(). Dispatch before the browser delivers its queued toggle.
  fireEvent.click(clear.element());
  const dialog = get('[role="dialog"]');
  expect(dialog.contains(document.activeElement)).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await expect.poll(() => dialog.isConnected).toBe(false);
  await expect.element(trigger).toHaveFocus();
});

it("opens a background question form without stealing focus and closes it on remote resolution", async () => {
  await themedViewport(1280, 740, "light");
  const rooms = ["lead", "other"].map((id) => workspace(id, { agents: [agent("a")] }));
  const { sock } = mountSocketApp("lead", initFrame(rooms));
  const { receive } = socketReceiver(sock);
  const dialog: UiDialogRequest = {
    ...request("other"),
    method: "questions",
    title: "Choose next step",
    questions: [{ id: "step", question: "Continue?", options: [{ label: "Continue" }] }],
  };
  const composer = get(".chat-input");
  composer.focus();
  receive({ type: "ui_dialog_request", dialog });
  expect(document.activeElement).toBe(composer);
  await page.getByRole("button", { name: "Open session" }).click();
  const form = page.getByRole("dialog", { name: dialog.title });
  await expect.element(form).toBeVisible();
  await form.getByRole("radio", { name: "Continue" }).click();
  await expect.element(form.getByRole("button", { name: "Stop turn" })).toBeVisible();
  await form.getByRole("button", { name: "Submit" }).click();
  const reason = "Check your answer and try again.";
  receive({ type: "ui_dialog_rejected", ...dialog, reason });
  await expect.element(form.getByRole("status")).toHaveTextContent(reason);
  await expect.element(form.getByRole("radio", { name: "Continue" })).toBeChecked();
  receive({ type: "ui_dialog_resolved", ...dialog });
  await expect.element(form).not.toBeInTheDocument();
});
