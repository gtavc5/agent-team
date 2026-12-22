import { fireEvent, render, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { DiagramCache, DiagramCacheContext, DiagramCacheScope } from "../../src/chat/diagramCache";
import { ImageLightbox } from "../../src/chat/ImageLightbox";
import { MdBlock } from "../../src/chat/markdown";
import { MessageItem } from "../../src/chat/messages";
import { TranscriptChoiceScope } from "../../src/chat/transcriptChoices";
import { AgentsPanel } from "../../src/panels/AgentsPanel";
import { DiffView } from "../../src/panels/ChangesView";
import { CodeView } from "../../src/documents/CodeView";
import type { UiDialogRequest } from "../../src/domain/client";
import { SidePanel } from "../../src/panels/SidePanel";
import { ConfirmDialog, AddAgentDialog, CreateWorkspaceDialog } from "../../src/workspace/dialogs";
import { UiDialogModal } from "../../src/workspace/UiDialogModal";
import { initFrame } from "../fakeSocket";
import { agentsActions, renderAgents } from "../helpers/agentsPanel";
import {
  bounds,
  box,
  button,
  cleanupSocketApp,
  contentsRange,
  emulateMotion,
  emulateTouch,
  expectNoHorizontalOverflow,
  expectTouchCorners,
  get,
  hits,
  mountSocketApp,
  socketReceiver,
  tapCenter,
} from "../helpers/appBrowserKit";
import { deferred } from "../helpers/deferred";
import { changesAt, diffFile, directory, jsonReply } from "../helpers/fileFixtures";
import { nextPaint, themedViewport } from "../helpers/browser";
import { paintedContrast } from "../helpers/contrast";
import { agent, message, objective, project, workspace } from "../helpers/fixtures";
import "../../src/styles.css";

const viewports = [
  { width: 1280, theme: "light" },
  { width: 390, theme: "dark" },
];
const noop = () => {};
const longText = "A long name that must not push other controls off the edge ".repeat(8).trim();
const focused = (locator: ReturnType<typeof button>) => expect.element(locator).toHaveFocus();
const escape = () => userEvent.keyboard("{Escape}");
const originalTheme = document.documentElement.getAttribute("data-theme");
let touch = false;

afterEach(async () => {
  cleanupSocketApp();
  document.querySelector("style[data-workbench-report-fonts]")?.remove();
  if (originalTheme !== null) document.documentElement.setAttribute("data-theme", originalTheme);
  if (touch) await emulateTouch(false);
  touch = false;
  await emulateMotion();
});

function expectHorizontalFit(inner: DOMRect, outer: DOMRect) {
  expect(inner.width).toBeGreaterThan(0);
  expect(inner.height).toBeGreaterThan(0);
  expect(inner.left).toBeGreaterThanOrEqual(outer.left - 1);
  expect(inner.right).toBeLessThanOrEqual(outer.right + 1);
}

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

it.each(viewports)(
  "opens Files, Changes and Board previews, then checks composer popups at $width px",
  async ({ width, theme }) => {
    await themedViewport(width, 840, theme);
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
    const commands = [
      { name: "review", description: "Review", argumentHint: "" },
      {
        name: longText.replaceAll(" ", "-"),
        description: longText,
        argumentHint: "",
        source: "skill" as const,
      },
    ];

    const { sock } = mountSocketApp(
      lead.id,
      initFrame([lead], { projects: [boardProject], globalCommands: commands }),
    );
    socketReceiver(sock).historyPage(lead.id, [], { hasMore: false });

    const filesRail = page.getByRole("button", { name: "Files", exact: true });
    await filesRail.click();
    const files = page.getByRole("complementary", { name: "Files", exact: true });
    await expect.element(files).toHaveFocus();
    // The button name includes the file size as well as its name.
    const entry = files.getByRole("button", { name: imageName, exact: false });
    await expect.element(entry).toBeVisible();
    const directoryBar = get(".fp-bar", files.element());
    expectNoHorizontalOverflow(1, directoryBar);
    await entry.click();
    await checkImage(files.element(), ".fp-bar", 0);
    const pathCopy = files.getByRole("button", { name: "Copy path" });
    await pathCopy.click();
    const copiedPath = files.getByRole("button", { name: "Copied", exact: true });
    await expect.element(copiedPath).toBeVisible();
    expect(await navigator.clipboard.readText()).toBe(`/repo/${imageName}`);
    (copiedPath.element() as HTMLElement).focus();
    await userEvent.tab();
    const imageCopy = files.getByTitle("Copy image");
    await expect.element(imageCopy).toHaveFocus();
    const raw = files.getByRole("link", { name: "Raw" });
    await expect.element(raw).toHaveAttribute("rel", "noopener noreferrer");
    await escape();
    await expect.element(files).not.toBeInTheDocument();

    await button("Changes").click();
    const changes = page.getByRole("complementary", { name: "Changes", exact: true });
    await expect.element(changes).toBeVisible();
    const changesPanel = get(".files-panel", changes.element());
    const toolbar = get(".fp-bar", changesPanel);
    // Measure after the sheet entrance, before releasing the pending file list.
    await Promise.all(
      changes
        .element()
        .getAnimations({ subtree: true })
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished),
    );
    const loadingBar = bounds(toolbar);
    const indicator = changes.getByRole("status", { name: "Loading changes" }).element();
    const preview = indicator.parentElement!;
    const frame = box(preview);
    const mark = box(indicator);
    expect(Math.abs(mark.left + mark.width / 2 - frame.left - frame.width / 2)).toBeLessThan(1);
    expect(Math.abs(mark.top + mark.height / 2 - frame.top - frame.height / 2)).toBeLessThan(1);
    expect(indicator.textContent).toBe("");
    const subtitle = get(".side-panel-sub", changes.element());
    const firstAction = changes.getByRole("button").first().element();
    expect(subtitle.scrollWidth).toBeGreaterThan(subtitle.clientWidth);
    expect(box(firstAction).left - box(subtitle).right).toBeGreaterThanOrEqual(8);
    expect(loadingBar.height).toBeGreaterThan(0);
    const diffFileRow = { path: "src/a.ts", status: "modified", added: 1, removed: 7 } as const;
    changesReply.resolve(jsonReply(changesAt("/repo", [diffFileRow])));
    await expect.poll(() => changesPanel.querySelector(".changes-head")).not.toBeNull();
    await Promise.all(preview.getAnimations().map((animation) => animation.finished));
    const probed =
      ".fp-path, .fp-bar .change-count, .changes-head, .change-folder, .change-entry, .change-folder .bn-caret";
    // Font swaps naturally change inline glyph widths (e.g. .change-count vs .fp-path);
    // lock vertical geometry across swaps while keeping .fp-bar's full frame fixed.
    const vertical = (el: Element) => {
      const { y, height } = box(el);
      return { y, height };
    };
    const snap = () => [...changesPanel.querySelectorAll(`.fp-bar, ${probed}`)].map(vertical);
    const beforeFonts = snap();
    expect(bounds(get(".fp-bar", changesPanel))).toEqual(loadingBar);
    expect(get(".fp-bar .change-count", changesPanel).textContent).toContain("−7");
    await document.fonts.ready;
    for (const fallback of ["serif", ""]) {
      changesPanel.style.fontFamily = fallback;
      changesPanel.style.setProperty("--font-mono", fallback);
      await nextPaint();
      expect(bounds(get(".fp-bar", changesPanel))).toEqual(loadingBar);
      expect(snap()).toEqual(beforeFonts);
    }
    fireEvent.click(get(".change-entry", changesPanel));
    await expect.poll(() => changesPanel.querySelector(".diff-view")).not.toBeNull();
    expect(bounds(toolbar)).toEqual(loadingBar);
    const diffPathCopy = changes.getByRole("button", { name: "Copy path" });
    const fileName = get(".fp-path", toolbar);
    expectHorizontalFit(box(diffPathCopy.element()), box(toolbar));
    expect(box(fileName).right).toBeLessThanOrEqual(box(diffPathCopy.element()).left);

    await diffPathCopy.click();
    await expect.element(changes.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await navigator.clipboard.readText()).toBe("/repo/src/a.ts");
    await escape();
    await expect.element(changes).not.toBeInTheDocument();

    const rail = get(width === 390 ? ".header-rail" : ".side-rail");
    const boardRail = button("Objectives of Workbench", page.elementLocator(rail));
    // BoardPage restores its opener. Establish keyboard focus before opening
    // it so this checks restoration, regardless of the browser's pointer focus.
    (boardRail.element() as HTMLElement).focus();
    await focused(boardRail);
    // Windows Server CI defaults to prefers-reduced-motion: reduce; force normal
    // motion and observe transitionrun so a slow frame cannot outrun the fade.
    await emulateMotion("no-preference");
    const transitions: string[] = [];
    const onTransition = (event: TransitionEvent) => {
      if ((event.target as Element | null)?.matches?.(".board-page")) {
        transitions.push(event.propertyName);
      }
    };
    document.addEventListener("transitionrun", onTransition);
    const board = page.getByRole("dialog", { name: "Workbench objectives" });
    try {
      await boardRail.click();
      await expect.element(board).toBeVisible();
      await expect.poll(() => transitions.length).toBeGreaterThan(0);
    } finally {
      document.removeEventListener("transitionrun", onTransition);
    }
    const linked = board.getByRole("complementary", { name: "Priority clarity" });
    await expect.element(linked).toBeVisible();
    await escape();
    await expect.element(linked).not.toBeInTheDocument();
    await expect.element(board.getByPlaceholder("Search objectives…")).toBeVisible();
    const search = box(board.getByPlaceholder("Search objectives…").element());
    const views = box(board.getByRole("group", { name: "View" }).element());
    if (width === 390) {
      expect(search.top).toBeCloseTo(views.top, 1);
      expect(search.height).toBeCloseTo(views.height, 1);
    }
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
    if (width === 390)
      expect(bounds(detail.element())).toEqual(bounds(get(".bp-body", board.element())));
    await userEvent.tab();
    await focused(button(width === 390 ? "Back" : "Close details", board));
    await escape();

    await board.getByRole("button", { name: "Notes" }).click();
    const notes = page.getByRole("dialog", { name: "Workbench notes" });
    await notes.getByRole("treeitem", { name: imageName }).click();
    const note = notes.getByRole("region", { name: imageName });
    await checkImage(note.element(), ".bn-bar", 1);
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
    const seal = board.getByRole("button", { name: "Seal project" });
    await seal.click();
    const confirm = page.getByRole("dialog", { name: "Seal project" });
    await expect.element(confirm.getByRole("button", { name: "Cancel" })).toHaveFocus();
    const confirmation = box(confirm.element());
    expectHorizontalFit(confirmation, box(document.documentElement));
    expect(confirmation.top).toBeGreaterThanOrEqual(0);
    expect(confirmation.bottom).toBeLessThanOrEqual(innerHeight);
    await userEvent.tab({ shift: true });
    await expect.element(confirm.getByRole("button", { name: "Seal project" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(projectActions).toHaveFocus();
    expect(sock.frames().some((frame) => frame.type === "seal_project")).toBe(false);
    await userEvent.keyboard("{Escape}");
    // Reopening must work immediately, including while the board fades.
    expect(document.activeElement).toBe(boardRail.element());
    expect(hits(boardRail.element())).toBe(true);
    await expect.element(board).not.toBeInTheDocument();
    await boardRail.click();
    await expect.element(linked).toBeVisible();
    await board.getByRole("button", { name: longText, exact: true }).click();
    await expect.element(board).not.toBeInTheDocument();
    await expect.element(filesRail).toBeVisible();
    const input = get(".chat-input");
    for (const [kind, short, all, label, meta] of [
      ["mention", "@Agent", "@", ".mention-name", ".mention-model"],
      ["command", "/review", "/", ".command-name", ".command-desc"],
    ] as const) {
      const checkPopup = (value: string) => {
        fireEvent.change(input, { target: { value } });
        const popup = get(`.${kind}-popup`);
        const rect = box(popup);
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(innerWidth);
        return popup;
      };
      const popup = checkPopup(short);
      const inlineMeta = width !== 390 || kind === "mention";
      if (inlineMeta) {
        const gap = box(get(meta, popup)).left - box(get(label, popup)).right;
        expect(gap).toBeGreaterThanOrEqual(0);
        expect(gap).toBeLessThanOrEqual(16);
      }
      checkPopup(all);
      const items = [...popup.querySelectorAll<HTMLElement>(`.${kind}-item`)];
      expectNoHorizontalOverflow(1, popup, ...items);
      for (const selector of inlineMeta ? [label, meta] : [label]) {
        const text = get(selector, items[1]);
        expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
      }
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

    async function checkImage(host: Element, barSelector: string, rawIndex: number) {
      const within = page.elementLocator(host);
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
      expect(box(img).width).toBeLessThan(img.naturalWidth);
      expect(box(img).width / box(img).height).toBeCloseTo(4, 1);
      expectHorizontalFit(box(img), box(img.parentElement!));
      expectHorizontalFit(box(img), box(document.documentElement));
      expect(host.querySelector(".file-image svg, .file-image script")).toBeNull();
      const bar = get(barSelector, host);
      try {
        if (width === 1280 && barSelector === ".fp-bar") bar.style.width = "300px";
        if (barSelector === ".fp-bar") {
          const path = get(".fp-path", bar);
          const action = within.getByTitle("Copy path");
          await action.hover();
          expect(path.scrollWidth).toBeGreaterThan(path.clientWidth);
          expect(box(action.element()).left - box(get("bdi", path)).right).toBeGreaterThanOrEqual(
            8,
          );
        }
        for (const control of bar.querySelectorAll(".fp-btn, .bn-path, .fp-path")) {
          expectHorizontalFit(box(control), box(bar));
          if (control.matches(".fp-path, .bn-path"))
            expect(box(control).width).toBeGreaterThanOrEqual(64);
        }
      } finally {
        bar.style.width = "";
      }
    }
  },
);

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

it.each([
  { name: "New Session", width: 1280, theme: "light" },
  { name: "Add Agent", width: 390, theme: "dark" },
  { name: "Permission needed", width: 390, theme: "dark" },
])("returns focus after using $name at $width px", async ({ name, width, theme }) => {
  await themedViewport(width, 760, theme);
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
              presets={["Laffey", "Allen", "Perseus", "Shorekeeper", "Ayanami"].map((name) => ({
                name,
                avatar: name[0],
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
  expectHorizontalFit(box(dialog.element()), box(document.documentElement));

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
    const active = dialog.getByRole("option", { selected: true });
    await expect.element(active).toHaveTextContent("/repo/src/");
    await expect
      .poll(() => box(active.element()).bottom)
      .toBeLessThanOrEqual(box(dialog.getByRole("listbox").element()).bottom);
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
    const presets = dialog.getByRole("group", { name: "Agent presets" }).getByRole("button");
    for (const preset of presets.elements()) {
      const marks = [...contentsRange(preset.lastElementChild!).getClientRects()];
      expect(marks).toHaveLength(1);
      expectHorizontalFit(marks[0], box(preset));
      expectHorizontalFit(box(preset), box(dialog.element()));
    }
    const ayanami = button("Ayanami", dialog);
    await userEvent.tab({ shift: true });
    await focused(ayanami);
    await userEvent.keyboard(" ");
    await expect.element(presets.getByText("Ayanami")).toBeVisible();
    await expect.element(ayanami).toHaveAttribute("aria-pressed", "true");
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
  } else {
    const allow = dialog.getByRole("button", { name: "Allow" });
    const deny = dialog.getByRole("button", { name: "Deny" });
    expect(box(allow.element()).top).toBeGreaterThanOrEqual(
      box(dialog.getByText("Choose how to continue.").element()).bottom,
    );
    await expect.element(allow).toHaveFocus();
    await userEvent.tab();
    await expect.element(deny).toHaveFocus();
    touch = true;
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
    expect(matchMedia("(hover: none)").matches).toBe(true);
    await tapCenter(deny.element(), true);
  }
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(opener).toHaveFocus();
});

it("keeps a background extension request reachable above the phone composer and safe area", async () => {
  await themedViewport(390, 740, "dark");
  const session = cdp();
  await session.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34 } });
  try {
    const agents = [agent("a")];
    const rooms = ["lead", "other"].map((id) => workspace(id, { agents }));
    const { sock } = mountSocketApp("lead", initFrame(rooms));
    const { historyPage, receive } = socketReceiver(sock);
    const content = "Enough history to scroll the transcript. ".repeat(7);
    const history = Array.from({ length: 18 }, (_, i) =>
      message(`m${i}`, { timestamp: 1000 + i, content }),
    );
    historyPage("lead", history, { hasMore: false });
    receive({ type: "ui_dialog_request", dialog: request("other") });
    const alert = get(".ui-dialog-alert");
    const composer = get(".input-area");
    const clearance = () => box(composer).top - box(alert).bottom;
    expect(clearance()).toBeGreaterThanOrEqual(0);
    const top = box(alert).top;
    const input = get(".chat-input");
    expect(box(input).bottom).toBeLessThanOrEqual(innerHeight - 34);
    fireEvent.change(input, { target: { value: "Draft\n".repeat(12) } });
    await expect.poll(() => top - box(alert).top).toBeGreaterThan(40);
    expect(clearance()).toBeGreaterThanOrEqual(0);
    expect(hits(input)).toBe(true);
    const transcript = get(".messages");
    transcript.scrollTop = 0;
    fireEvent.scroll(transcript);
    const jump = page.getByRole("button", { name: /Jump to latest/ });
    await expect.element(jump).toBeVisible();
    expect(box(jump.element()).top).toBeGreaterThanOrEqual(box(alert).bottom);
    receive({ type: "error", message: "A long server error ".repeat(16) });
    expect(box(".error-toast").bottom).toBeLessThan(box(jump.element()).top);
    expect(hits(jump.element())).toBe(true);
    const open = page.getByRole("button", { name: "Open session" });
    (open.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("dialog", { name: "Permission needed" })).toBeVisible();
  } finally {
    await session.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
  }
});

it("stacks phone side-panel sheets above Jump to latest and below toasts without horizontal overflow", async () => {
  await themedViewport(390, 740, "dark");
  await emulateMotion("reduce");
  stubWorkbenchFiles();
  const worker = workspace("worker", {
    agents: [
      agent("a", {
        backgroundTasks: [{ id: "bg-1", type: "bash", description: "npm test", since: 1 }],
      }),
    ],
    projectLink: { projectId: "p", role: "worker" },
  });
  const { sock } = mountSocketApp(
    worker.id,
    initFrame([worker], { projects: [project("p", { leadWorkspaceId: "lead" })] }),
  );
  const { historyPage, receive } = socketReceiver(sock);
  historyPage(
    worker.id,
    Array.from({ length: 18 }, (_, i) =>
      message(`m${i}`, { timestamp: 1000 + i, content: "History row. ".repeat(10) }),
    ),
    { hasMore: false },
  );
  const transcript = get(".messages");
  transcript.scrollTop = 0;
  fireEvent.scroll(transcript);
  const jump = page.getByRole("button", { name: /Jump to latest/ });
  await expect.element(jump).toBeVisible();
  const jumpRect = box(jump.element());
  const composer = box(".input-area");
  expect(jumpRect.left + jumpRect.right).toBeCloseTo(composer.left + composer.right, 0);
  expect(composer.top - jumpRect.bottom).toBeGreaterThan(10);
  expectTouchCorners(jump.element(), 44, 44);

  for (const [buttonName, panelName] of [
    ["Agents and sessions", "Agents"],
    ["Files", "Files"],
    ["Changes", "Changes"],
  ] as const) {
    await button(buttonName).click();
    const panel = page.getByRole("complementary", { name: panelName, exact: true });
    await expect.element(panel).toBeVisible();
    const el = panel.element();
    if (panelName === "Files") await expect.element(panel.getByText(imageName)).toBeVisible();
    if (panelName === "Agents") {
      await expect.element(panel.getByText("npm test")).toBeVisible();
      expect(panel.getByRole("button", { name: /^(Fold|Unfold) / }).elements()).toHaveLength(0);
    }
    const rect = box(el);
    expect(rect.left).toBeGreaterThan(0);
    expect(rect.left).toBeCloseTo(innerWidth - rect.right, 1);
    expect(rect.left).toBeCloseTo(innerHeight - rect.bottom, 1);
    if (panelName === "Changes") {
      expect(rect.top).toBeGreaterThan(rect.left);
      expect(rect.height).toBeGreaterThan(innerHeight * 0.8);
    } else {
      expect(rect.height).toBeLessThan(innerHeight * 0.5);
    }
    expect(hits(get(".side-panel-close", el))).toBe(true);
    expectNoHorizontalOverflow(0, el, get(".side-panel-body", el));
    // A short directory can end below Jump. Its scrim still intercepts that tap.
    expect(hits(el, jumpRect) || hits(get(".sheet-scrim"), jumpRect)).toBe(true);
    expect(hits(jump.element(), jumpRect)).toBe(false);
    document.body.dataset.wallpaper = "";
    receive({ type: "error", message: "Toast pierces sheet" });
    const reachable = hits(get(".error-toast"));
    delete document.body.dataset.wallpaper;
    expect(reachable).toBe(true);
    fireEvent.click(get(".error-toast"));
    await escape();
    await expect.element(panel).not.toBeInTheDocument();
  }
});

it.each(["light", "dark"])(
  "centres the phone lightbox and keeps its title legible in %s",
  async (theme) => {
    await themedViewport(375, 812, theme);
    await emulateMotion("reduce");
    const src = `data:image/svg+xml,${encodeURIComponent(imageBytes)}`;
    render(<ImageLightbox src={src} alt={imageName} onClose={noop} />);
    const dialog = page.getByRole("dialog", { name: imageName });
    await expect.element(dialog.getByRole("img")).toBeVisible();
    const img = dialog.getByRole("img").element() as HTMLImageElement;
    await img.decode();
    const dock = dialog.getByRole("group").element();
    const dockStyle = getComputedStyle(dock);
    expect(dockStyle.backdropFilter).not.toBe("none");
    for (const control of dock.querySelectorAll("a,button")) {
      expect(hits(control)).toBe(true);
      expect(box(control).height).toBeGreaterThanOrEqual(44);
      expect(
        paintedContrast(getComputedStyle(control).color, [
          theme === "light" ? "black" : "white",
          dockStyle.backgroundColor,
        ]),
      ).toBeGreaterThanOrEqual(4.5);
    }
    const frame = box(img);
    expect(frame.bottom).toBeLessThan(box(dock).top);
    expect(frame.width).toBeGreaterThan(0);
    expect(frame.width).toBeLessThan(innerWidth);
    expect((frame.left + frame.right) / 2).toBeCloseTo(innerWidth / 2, 0);
    expect(Math.abs((frame.top + frame.bottom) / 2 - innerHeight / 2)).toBeLessThan(
      innerHeight * 0.05,
    );
    const overlay = getComputedStyle(dialog.element().parentElement!).backgroundColor;
    const title = getComputedStyle(get(".lightbox-title")).color;
    const behind = theme === "light" ? "black" : "white";
    expect(paintedContrast(behind, [behind, overlay])).toBeGreaterThan(4.5);
    expect(paintedContrast(title, [behind, overlay])).toBeGreaterThanOrEqual(4.5);
    expect(hits(button("Close", dialog).element())).toBe(true);
    expectNoHorizontalOverflow(0, dialog.element());
  },
);

it("enlarges small Graphviz drawings without distorting or changing the inline diagram", async () => {
  await themedViewport(390, 800, "dark");
  await emulateMotion("reduce");
  const { container } = render(<MdBlock>{fence("dot", "digraph { a -> b }")}</MdBlock>);
  await button("Preview diagram").click();
  const svg = await renderedDiagram(container);
  const before = box(svg);
  await button("Enlarge diagram").click();
  const image = page.getByRole("dialog").getByRole("img");
  await expect.element(image).toBeVisible();
  const frame = box(image.element());
  expect(frame.width).toBeGreaterThan(before.width);
  expect(frame.height).toBeGreaterThan(before.height);
  expect(frame.width / frame.height).toBeCloseTo(before.width / before.height, 1);
  await escape();
  expect(box(svg).height).toBe(before.height);
});

it("keeps wrapped tool output clear of Copy after scrolling within the block", async () => {
  await themedViewport(390, 800, "light");
  touch = true;
  await emulateTouch(true);
  const { container } = render(
    <div className="event-content">
      <MdBlock>{fence("text", "x".repeat(3500))}</MdBlock>
    </div>,
  );
  const output = get("pre", container);
  output.scrollTop = 150;
  expect(output.scrollTop).toBeGreaterThan(0);
  const mark = box(button("Copy").element());
  const lines = [...contentsRange(get("code", output)).getClientRects()].filter(
    (line) => line.top < mark.bottom && line.bottom > mark.top,
  );
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) expect(line.right).toBeLessThan(mark.left);
});

it("keeps the preview in front of Files through zoom, reset and Escape", async () => {
  await themedViewport(1280, 800, "dark");
  await emulateMotion("reduce");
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
  await themedViewport(390, 800, "light");
  const src = "data:image/png;base64,AAAA";
  render(<MdBlock>{`![Broken](${src})`}</MdBlock>);
  await expect.element(page.getByRole("img")).not.toBeInTheDocument();
  await button(/Broken/).click();
  const modal = page.getByRole("dialog");
  await expect.element(button("Zoom in", modal)).toBeDisabled();
  await expect.element(modal.getByRole("link", { name: "Download" })).toHaveAttribute("href", src);
  await page.elementLocator(get(".lightbox-stage")).click();
  await expect.element(modal).not.toBeInTheDocument();
});

it("zooms around the fingers, hands pinch off to bounded pan and dismisses only at fit", async () => {
  await themedViewport(390, 800, "light");
  await emulateMotion("reduce");
  touch = true;
  await emulateTouch(true);
  const src = `data:image/svg+xml,${encodeURIComponent(imageBytes)}`;
  function Viewer() {
    const [open, setOpen] = useState(true);
    return open && <ImageLightbox src={src} alt="Drawing" onClose={() => setOpen(false)} />;
  }
  render(<Viewer />);
  const modal = page.getByRole("dialog");
  const reset = button("Reset zoom", modal);
  await expect.element(reset).toBeVisible();
  const image = modal.getByRole("img").element() as HTMLImageElement;
  await image.decode();
  const initial = box(image);
  const y = (initial.top + initial.bottom) / 2;
  const frame = window.frameElement!.getBoundingClientRect();
  const gesture = async (
    type: "touchStart" | "touchMove" | "touchEnd",
    points: number[][] = [],
  ) => {
    await cdp().send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map(([id, x, top]) => ({
        id,
        x: frame.x + (x * frame.width) / innerWidth,
        y: frame.y + (top * frame.height) / innerHeight,
      })),
    });
  };
  for (let i = 0; i < 2; i++) {
    await gesture("touchStart", [[1, 130, y]]);
    await gesture("touchEnd");
  }
  await expect.element(reset).toHaveTextContent("250%");
  expect(box(image).left + box(image).right).toBeGreaterThan(innerWidth);
  await reset.click();
  await expect.element(reset).toHaveTextContent("100%");
  await gesture("touchStart", [
    [1, 150, y],
    [2, 230, y],
  ]);
  await gesture("touchMove", [
    [1, 60, y],
    [2, 340, y],
  ]);
  await nextPaint();
  expect(box(image).width).toBeGreaterThan(initial.width * 2);
  // CDP lifts all fingers on touchEnd. Continue the pan with one new contact.
  await gesture("touchEnd");
  await gesture("touchStart", [[1, 90, y]]);
  await gesture("touchMove", [[1, 370, y + 160]]);
  await gesture("touchEnd");
  await nextPaint();
  expect(box(image).left).toBeLessThanOrEqual(initial.left + 1);
  expect(box(image).right).toBeGreaterThanOrEqual(initial.right - 1);
  await reset.click();
  await expect.element(reset).toHaveTextContent("100%");
  await gesture("touchStart", [[1, 190, y]]);
  await gesture("touchMove", [[1, 190, y + 170]]);
  await gesture("touchEnd");
  await expect.element(modal).not.toBeInTheDocument();
});

it.each(["light", "dark"])(
  "keeps dialog text legible over opposing wallpaper in %s",
  async (theme) => {
    await themedViewport(1280, 800, theme);
    await emulateMotion("reduce");
    render(
      <ConfirmDialog title="Close" body="Close this workspace?" onClose={noop} onConfirm={noop} />,
    );
    const panel = page.getByRole("dialog").element();
    try {
      for (const level of ["", "airy", "standard", "focused"]) {
        document.body.toggleAttribute("data-wallpaper", !!level);
        document.body.dataset.glass = level;
        const style = getComputedStyle(panel);
        const ink = getComputedStyle(get(".dialog-body", panel)).color;
        expect(style.backdropFilter).not.toBe("none");
        expect(
          paintedContrast(ink, [theme === "light" ? "black" : "white", style.backgroundColor]),
        ).toBeGreaterThanOrEqual(4.5);
      }
    } finally {
      delete document.body.dataset.wallpaper;
      delete document.body.dataset.glass;
    }
  },
);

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
const contrast = (fg: string, bg: string) =>
  paintedContrast(fg, [bg], { opaque: true, validateColors: true, resetCanvas: true });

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
    width: 1280,
    theme: "light",
    source: 'digraph G { a [label="Start"]; a -> b [label="next"]; }',
  },
  {
    language: "mermaid",
    width: 390,
    theme: "dark",
    source: `flowchart LR\n${Array.from({ length: 9 }, (_, i) => `N${i}[${i ? `Node ${i}` : "Start"}]`).join(" --> ")}`,
  },
])(
  "renders $language with readable paint and bounded geometry at $width px",
  { timeout: 25_000 },
  async ({ language, width, theme, source }) => {
    await themedViewport(width, 844, theme);
    if (width === 390) {
      touch = true;
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
      expect(matchMedia("(hover: none)").matches).toBe(true);
    }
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
    await document.fonts.ready;
    const pre = get("pre", container);
    const after = page.getByText("After.").element();
    const block = get(".code-block", container);
    const toggle = page.getByRole("button", { name: "Preview diagram" });
    const copy = page.getByRole("button", { name: "Copy" });
    const controls = [toggle.element(), copy.element()];
    function expectPreviewControlsHittable() {
      for (const button of controls) {
        // Probe just inside the corners of the centered 36 × 32 px hit rectangle.
        expectTouchCorners(button, 36, 32);
      }
    }
    if (width === 390) expectPreviewControlsHittable();
    const watched = [pre, after, ...controls];
    const geometry = () => watched.map(bounds);
    const before = geometry();
    const gap = box(after).top - box(pre).bottom;
    try {
      await toggle.click();
      const status = page.getByRole("status");
      await expect.element(status).toHaveTextContent("Rendering diagram…");
      expect(pre.hidden).toBe(false);
      expect(geometry()).toEqual(before);
      expect(box(status.element()).right).toBeLessThanOrEqual(box(copy.element()).left);
      const paint = getComputedStyle(status.element());
      expect(contrast(paint.color, paint.backgroundColor)).toBeGreaterThanOrEqual(4.5);
    } finally {
      release();
    }
    const svg = await renderedDiagram(container);
    const preview = svg.closest<HTMLElement>(".diagram-preview")!;
    expect(svg.textContent).toContain("Start");
    expect(pre.hidden).toBe(true);
    expect(box(preview).top).toBeCloseTo(before[0].y, 0);
    expect(box(after).top - box(preview).bottom).toBeCloseTo(gap, 0);
    expectHorizontalFit(box(preview), box(block));
    expect(block.scrollWidth).toBeLessThanOrEqual(block.clientWidth + 1);
    if (width === 390) {
      expectPreviewControlsHittable();
      expect(preview.scrollWidth).toBeGreaterThan(preview.clientWidth);
      preview.scrollLeft = 100;
      expect(preview.scrollLeft).toBeGreaterThan(0);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

    function expectPaint() {
      const text = preview.querySelector("svg text")!;
      const line = preview.querySelector(".flowchart-link, .edge path")!;
      const backdrop = getComputedStyle(preview).backgroundColor;
      expect(contrast(getComputedStyle(text).fill, backdrop)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(getComputedStyle(line).stroke, backdrop)).toBeGreaterThanOrEqual(3);
    }
    expectPaint();
    const otherTheme = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = otherTheme;
    await expect
      .poll(() => container.querySelector(".diagram-preview")?.getAttribute("data-theme"))
      .toBe(otherTheme);
    await Promise.all(preview.getAnimations().map((animation) => animation.finished));
    expectPaint();
    await page.getByRole("button", { name: "Show code" }).click();
    expect(pre.hidden).toBe(false);
    expect(pre.textContent).toContain(source);
  },
);

it(
  "keeps rendered Mermaid inert and blocks image nodes before requesting their source",
  { timeout: 25_000 },
  async () => {
    await themedViewport(390, 840, "light");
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
  "keeps Mermaid marker IDs separate and reserves the preview height after eviction",
  { timeout: 25_000 },
  async () => {
    await themedViewport(390, 844, "light");
    const choices = new Map();
    const source = fence(
      "mermaid",
      "---\nconfig:\n  layout: elk\n---\nflowchart LR\nA[Start] --> B[Finish]",
    );
    const chat = (ids: string[], width = 350) => (
      <DiagramCacheScope workspaceId="w">
        <div style={{ width }}>
          <DiagramMessage>
            {ids.map((id) => (
              <TranscriptChoiceScope key={id} id={id} choices={choices}>
                <MdBlock>{source}</MdBlock>
              </TranscriptChoiceScope>
            ))}
          </DiagramMessage>
        </div>
      </DiagramCacheScope>
    );
    const view = render(chat(["a", "b"]));
    const previews = () => [
      ...view.container.querySelectorAll<HTMLElement>(".diagram-preview:has(svg)"),
    ];
    const toggles = () => page.getByRole("button", { name: "Preview diagram" });
    for (const button of toggles().elements()) fireEvent.click(button);
    await expect.poll(() => previews().length).toBe(2);
    const markerIds = (preview: HTMLElement) =>
      [...preview.querySelectorAll("marker[id]")].map((el) => el.id);
    const first = markerIds(previews()[0]);
    expect(first.length).toBeGreaterThan(0);
    expect(markerIds(previews()[1]).filter((id) => first.includes(id))).toEqual([]);
    const height = previews()[0].offsetHeight;
    await button("Enlarge diagram").first().click();
    const modal = page.getByRole("dialog");
    await expect.element(modal.getByRole("img")).toBeVisible();
    const drawing = modal.getByRole("img").element() as HTMLImageElement;
    await drawing.decode();
    const vb = previews()[0].querySelector("svg")!.viewBox.baseVal;
    expect(box(drawing).width / box(drawing).height).toBeCloseTo(vb.width / vb.height, 1);
    for (const id of first) expect(document.querySelectorAll(`#${CSS.escape(id)}`)).toHaveLength(1);
    await escape();
    await expect.element(modal).not.toBeInTheDocument();
    for (const id of ["c", "d", "e", "f"]) {
      view.rerender(chat([id]));
      fireEvent.click(toggles().element());
      await expect.poll(() => previews().length).toBe(1);
    }
    view.container.style.transform = "translateY(200vh)";
    view.rerender(chat(["a"], 300));
    expect(get(".diagram-reservation", view.container).offsetHeight).toBe(height);
    expect(get<HTMLPreElement>("pre", view.container).hidden).toBe(true);
    await nextPaint();
    expect(previews()).toHaveLength(0);
    view.container.style.transform = "";
    await expect.poll(() => previews()[0]?.offsetHeight).toBe(height);
  },
);

it.each([320, 402])(
  "keeps the phone agent identity and picker values aligned and operable at %i",
  async (width) => {
    await themedViewport(width, 800, width === 320 ? "light" : "dark");
    await emulateMotion("reduce");
    const model = "anthropic/claude-opus-5-5";
    function Panel() {
      const [effort, setEffort] = useState("");
      const worker = workspace("worker", {
        cwd: "/repo/checkouts/mobile",
        agents: [
          agent("a", {
            name: "Shorekeeper",
            model,
            effort,
            effortLevels: ["low", "high"],
            context: { tokens: 207000, window: 828000 },
          }),
        ],
        projectLink: { projectId: "p", role: "worker" },
      });
      return (
        <SidePanel
          title="Agents"
          subtitle={longText}
          maximized={false}
          width={null}
          onWidth={noop}
          onMaximize={noop}
          onClose={noop}
        >
          <AgentsPanel
            overview={width === 320}
            sessions={[worker]}
            project={undefined}
            activeWsId={worker.id}
            connected
            models={[
              { id: model, label: "Opus", backend: "pi", defaultEffort: "medium" },
              { id: "anthropic/claude-fable-5-1", label: "Fable", backend: "pi" },
            ]}
            actions={agentsActions(
              { onSetEffort: (_workspace, _agent, level) => setEffort(level) },
              () => noop,
            )}
          />
        </SidePanel>
      );
    }
    const { container } = render(<Panel />);
    if (width === 320) await button(/^Unfold /).click();
    await document.fonts.ready;
    const avatar = get(".agent-avatar", container);
    const name = get(".ap-agent-name", container);
    const [modelSelect, effortSelect] = container.querySelectorAll("select");
    const [modelText, effortText] = container.querySelectorAll<HTMLElement>(".ap-choice-label");
    const more = button("Actions for Shorekeeper").element();
    const middle = (el: Element) => box(el).top + box(el).height / 2;
    expect(Math.abs(middle(avatar) - middle(name))).toBeLessThan(2);
    expect(box(modelText).left).toBeCloseTo(box(name).left, 0);
    expect(box(modelText).top).toBeGreaterThan(box(name).bottom);
    if (width === 402)
      expect(box(effortText).bottom).toBeLessThan(box(button("mobile").element()).top);
    expect(box(modelSelect).right).toBeLessThanOrEqual(box(effortSelect).left);
    for (const control of [modelSelect, effortSelect, more]) {
      expectTouchCorners(control, 44, 44);
    }
    expectNoHorizontalOverflow(1, get(".agents-panel"), get(".ap-meta"), effortText);
    fireEvent.change(effortSelect, { target: { value: "low" } });
    expect(effortText.textContent).toBe(effortSelect.selectedOptions[0].textContent);
    await button("Actions for Shorekeeper").click();
    await expect.element(button("Clear Shorekeeper's context")).toHaveFocus();
  },
);

it("reveals long checkout paths and branches without displacing phone session actions", async () => {
  await themedViewport(320, 920, "dark");
  await emulateMotion("reduce");
  const name = "repo-" + "long-".repeat(20) + "checkout";
  const cwd = "/worktrees/" + name;
  const branch = "feat/" + "long-name-".repeat(18) + "mobile";
  const worker = workspace("worker", {
    cwd,
    agents: [agent("one"), agent("two"), agent("three")],
    git: { branch, dirty: 7, ahead: 0, behind: 0 },
    projectLink: { projectId: "p", role: "worker" },
  });
  const { container } = render(
    <SidePanel
      title="Agents"
      maximized={false}
      width={null}
      onWidth={noop}
      onMaximize={noop}
      onClose={noop}
    >
      <AgentsPanel
        sessions={[worker]}
        project={undefined}
        activeWsId={worker.id}
        connected
        models={[]}
        actions={agentsActions({}, () => noop)}
      />
    </SidePanel>,
  );
  await document.fonts.ready;
  const directory = button(name);
  const reporting = button("Reports to lead");
  const archive = button("Archive");
  await expect.element(directory).toHaveAttribute("aria-expanded", "false");
  await expect.element(button("Copy path")).not.toBeInTheDocument();
  for (const action of [directory, reporting, archive]) expect(hits(action.element())).toBe(true);
  await directory.click();
  await expect.element(page.getByText(cwd, { exact: true })).toBeVisible();
  await expect.element(page.getByText(branch, { exact: true })).toBeVisible();
  for (const action of [directory, reporting, archive, button("Copy path"), button("Copy branch")])
    expect(hits(action.element())).toBe(true);
  expectNoHorizontalOverflow(
    0,
    get(".side-panel-body", container),
    get(".ap-session-foot", container),
  );
  await directory.click();
  await expect.element(directory).toHaveAttribute("aria-expanded", "false");
  expect(hits(reporting.element())).toBe(true);
  await page.viewport(844, 390);
  await emulateMotion();
  const body = get(".side-panel-body", container);
  body.scrollTop = body.scrollHeight;
  const atBottom = body.scrollTop;
  await directory.click();
  await expect.poll(() => body.scrollTop).toBeGreaterThan(atBottom);
  await expect.poll(() => hits(button("Copy path").element())).toBe(true);
});

it.each(viewports)(
  "shows a distinct active Box on the $theme toolbar",
  async ({ width, theme }) => {
    await themedViewport(width, 844, theme);
    await emulateMotion("reduce");
    const ws = workspace("pen", { agents: [agent("a")] });
    mountSocketApp(ws.id, initFrame([ws]));
    await button("Selection mode").click();
    const toggle = button("Box selection");
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
    const bar = getComputedStyle(get(".pick-bar"));
    const active = getComputedStyle(toggle.element());
    const base = theme === "light" ? "white" : "black";
    expect(paintedContrast(bar.backgroundColor, [base])).toBeLessThan(1.5);
    expect(
      paintedContrast(bar.color, [theme === "light" ? "black" : "white", bar.backgroundColor]),
    ).toBeGreaterThanOrEqual(4.5);
    expect(paintedContrast(active.color, [active.backgroundColor])).toBeGreaterThanOrEqual(3);
    for (const color of [active.backgroundColor, bar.borderTopColor]) {
      expect(paintedContrast(color, [base, bar.backgroundColor])).toBeGreaterThanOrEqual(3);
    }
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

it("keeps model, effort and agent actions reachable at a narrow panel width", async () => {
  await themedViewport(1280, 840, "light");
  const model = "anthropic/claude-opus-5-5";
  const lead = agent("a", {
    name: longText,
    model,
    effortLevels: ["low", "high"],
    fast: true,
    color: "#fff",
  });
  const view = (width: number) => (
    <div style={{ width }}>
      <AgentsPanel
        sessions={[workspace("lead", { agents: [lead], lastMessageAt: 1, git: null, pr: null })]}
        project={undefined}
        activeWsId="lead"
        connected={true}
        models={[
          { id: model, label: "Opus", backend: "pi" },
          { id: "github-copilot/claude-opus-5-5", label: "Opus", backend: "pi" },
          { id: "antigravity-acp/gemini-4-neon", label: "gemini 4 neon", backend: "pi" },
        ]}
        actions={agentsActions({}, () => noop)}
      />
    </div>
  );
  const { container, rerender } = render(view(680));
  const row = get(".ap-agent-top", container);
  const name = get(".ap-agent-name", row);
  const meta = get(".ap-meta", row);
  const effort = get(".ap-effort", meta);
  const modelField = get(".ap-model:not(.ap-effort)", meta);
  const actions = page.getByRole("button", { name: /^Actions for / });
  const before = bounds(row);
  rerender(view(238));
  expect(box(row).height).toBe(before.height);
  expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
  expectNoHorizontalOverflow(0, row, meta);
  expectHorizontalFit(box(modelField), box(row));
  expectHorizontalFit(box(effort), box(row));
  expect(box(effort).left).toBeGreaterThanOrEqual(box(modelField).right);
  expectHorizontalFit(box(actions.element()), box(container.firstElementChild!));
  await actions.click();
  const clear = page.getByRole("button", { name: /^Clear .*'s context/ });
  await expect.element(clear).toHaveFocus();
  expect(hits(clear.element())).toBe(true);
  await userEvent.keyboard("{Escape}");
  await expect.element(actions).toHaveFocus();
});

it.each(viewports)(
  "scrolls code and diffs inside their panel without losing the gutter at $width px",
  async ({ width, theme }) => {
    await themedViewport(width, 844, theme);
    const code = `const sentence = ${JSON.stringify(longText)};`;
    const { container } = render(
      <div className="side-panel-body" style={{ width: 320 }}>
        <CodeView content={`${code}\n`} lang="typescript" target={{ path: "a.ts" }} />
        <DiffView
          lang="typescript"
          diff={diffFile("a.ts", `@@ -98 +99 @@\n-const n = 1;\n+${code}\n`)}
        />
      </div>,
    );
    for (const [host, gutter, text] of [
      [".code-view", ".code-gutter", ".code-text"],
      [".diff-view", ".diff-add .diff-gutter", ".diff-add .diff-code"],
    ]) {
      const scroller = get(host, container);
      const numbers = get(gutter, scroller);
      const line = get(text, scroller);
      const left = box(line).left;
      const gutterLeft = box(numbers).left;
      expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth + 200);
      scroller.scrollLeft = 160;
      expect(box(line).left).toBeLessThan(left - 100);
      expect(box(numbers).left).toBeCloseTo(gutterLeft);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

it.each(viewports)(
  "keeps worker reports readable within the transcript at $width px",
  async ({ width, theme }) => {
    const fonts = await Promise.all([
      import("../../src/fonts/sarasa-mono-sc/regular/result.css?inline"),
      import("../../src/fonts/sarasa-mono-sc/bold/result.css?inline"),
    ]);
    const style = document.createElement("style");
    style.dataset.workbenchReportFonts = "";
    style.textContent = fonts.map((font) => font.default).join("\n");
    document.head.append(style);
    await themedViewport(width, 820, theme);
    const workerAgent = agent("worker", { avatar: "L", color: "#765009", name: "Laffey" });
    const reportBody =
      "All checks passed and the complete worker report remains readable when it wraps. "
        .repeat(12)
        .trim();
    const report = (id: string, status: string) =>
      message(id, {
        kind: "user",
        agentId: null,
        content: `${status}:\n\n${reportBody}`,
        from: { workspaceId: "worker-source", name: "modules", role: "worker" },
      });
    const verboseWorker = {
      ...workerAgent,
      name: "Shorekeeper with a long worker identity ".repeat(4).trim(),
    };
    const { container } = render(
      <div className="messages">
        <MessageItem msg={report("plain", "Finished")} agents={[]} />
        <MessageItem msg={report("enhanced", "Finished")} agents={[]} workerAgent={workerAgent} />
        <MessageItem msg={report("long", "Progress")} agents={[]} workerAgent={verboseWorker} />
      </div>,
    );
    await document.fonts.ready;
    expect(
      [...document.fonts].some(
        (font) => font.family.includes("Sarasa") && font.status === "loaded",
      ),
    ).toBe(true);
    const enhancedMeta = get("#msg-enhanced .message-meta", container);
    const enhanced = get("#msg-enhanced .message-content", container);
    const prefix = get(".worker-report-prefix", enhancedMeta);
    const avatar = get(".worker-report-avatar .agent-avatar", prefix);
    const name = get(".worker-report-agent", prefix);
    expect(prefix.textContent).toContain("Finished:");
    expect(name.textContent).toBe("Laffey");
    expect(get("#msg-enhanced .from-author", container).textContent).toBe("modules");
    expect(enhanced.querySelector(".worker-report-prefix")).toBeNull();
    expect(enhanced.textContent).not.toMatch(/^Finished:/);
    expect(box(avatar).top).toBeGreaterThanOrEqual(box(prefix).top - 0.5);
    expect(box(avatar).bottom).toBeLessThanOrEqual(box(prefix).bottom + 0.5);
    expect(
      paintedContrast(getComputedStyle(name).color, [
        getComputedStyle(document.body).backgroundColor,
      ]),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(getComputedStyle(avatar).color, getComputedStyle(avatar).backgroundColor),
    ).toBeGreaterThanOrEqual(4.5);

    const longMeta = get("#msg-long .message-meta", container);
    const long = get("#msg-long .message-content", container);
    const marks = [...contentsRange(get(".worker-report-prefix", longMeta)).getClientRects()];
    if (width === 390) expect(new Set(marks.map((mark) => mark.top)).size).toBeGreaterThan(1);
    for (const mark of marks) expect(mark.right).toBeLessThanOrEqual(box(longMeta).right + 0.5);
    for (const content of [enhanced, long]) {
      expect(content.textContent).toContain(reportBody);
      expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth + 1);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

it.each(viewports)(
  "opens a background question form without stealing focus at $width px and closes it on remote resolution",
  async ({ width, theme }) => {
    await themedViewport(width, 740, theme);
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
    expectHorizontalFit(box(form.element()), box(document.documentElement));
    await form.getByRole("radio", { name: "Continue" }).click();
    await expect.element(form.getByRole("button", { name: "Stop turn" })).toBeVisible();
    await form.getByRole("button", { name: "Submit" }).click();
    const reason = "Check your answer and try again.";
    receive({ type: "ui_dialog_rejected", ...dialog, reason });
    await expect.element(form.getByRole("status")).toHaveTextContent(reason);
    await expect.element(form.getByRole("radio", { name: "Continue" })).toBeChecked();
    receive({ type: "ui_dialog_resolved", ...dialog });
    await expect.element(form).not.toBeInTheDocument();
  },
);
