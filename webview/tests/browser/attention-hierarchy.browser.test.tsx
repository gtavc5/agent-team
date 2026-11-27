import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, cdp, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { FOLDED_IDLE_STORAGE_KEY } from "../../src/sidebar/Sidebar";
import { collectSnapshot, SNAPSHOT_SELECTORS } from "../../src/dev/debugSnapshot";
import type { Message, Workspace } from "../../src/state/useServer";
import { FakeSocket } from "../fakeSocket";
import {
  nextPaint as painted,
  rowOffset,
  scrollGap,
  scrollTo,
  themedViewport,
} from "../helpers/browser";
import {
  box,
  centerY,
  contentsRange,
  emulateTouch,
  foregroundContrast,
  get,
  hover,
  mountSocketApp,
  openMobileSidebar,
  socketReceiver,
  styleOf,
  themes,
} from "../helpers/appBrowserKit";
import {
  agent as makeAgent,
  message,
  project as makeProject,
  workspace as makeWorkspace,
} from "../helpers/fixtures";
import { paintedContrast as contrastOf } from "../helpers/contrast";
import "../../src/styles.css";

const NOW = 1_800_000_000_000;
const agent = makeAgent("agent", { model: "model" });
const project = makeProject("proj", { createdAt: NOW });
const sealedProject = (id: string) =>
  makeProject(id, {
    name: "SealedProj",
    root: "/repo/sealed",
    createdAt: NOW + 10,
    leadWorkspaceId: "sealed-lead",
    status: "sealed",
    sealedReason: "Read-only archive",
  });
const workspace = (id: string, order: number, fields: Partial<Workspace> = {}) =>
  makeWorkspace(id, {
    agents: [agent],
    createdAt: NOW + order,
    projectLink: { projectId: project.id, role: id === "lead" ? "lead" : "worker" },
    ...fields,
  });
const projectLead = (
  item: ReturnType<typeof makeProject>,
  order: number,
  fields?: Partial<Workspace>,
) =>
  workspace(item.leadWorkspaceId!, order, {
    name: item.name,
    projectLink: { projectId: item.id, role: "lead" },
    ...fields,
  });
const lead = workspace("lead", 0);
const a = workspace("A", 1);
const b = workspace("B", 2);
const config = { presets: [], models: [], commands: [], hosts: {} };
const frame = (n: number, over: Partial<Message> = {}) =>
  message(`m${n}`, {
    agentId: agent.id,
    timestamp: NOW + n,
    content: `Reply ${n}\n\n${"The transcript is long enough to read in the middle. ".repeat(10)}`,
    ...over,
  });
const tallContent = Array.from(
  { length: 60 },
  (_, i) => `Paragraph ${i + 1} of a very long reply.`,
);
const busyAgent = (lastStreamAt = NOW, fields: Partial<typeof agent> = {}) => ({
  ...agent,
  busy: true,
  lastStreamAt,
  ...fields,
});
const row = (name: string) =>
  document.querySelector<HTMLElement>(`.task-item:has(.clip[title="${name}"])`);
const order = () =>
  [...document.querySelectorAll(".task-item .task-name-text > .clip")].map(
    (item) => item.textContent,
  );
const projectHeaderFor = (name: string, selector = ".ws-group-project") =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).find((element) =>
    element.textContent?.includes(name),
  )!;
const cue = (name: string) => row(name)?.querySelector(".session-attention")?.textContent;
function mount(workspaces?: Workspace[], active = "lead", projects = [project]) {
  const { view, sock } = mountSocketApp(active);
  const { receive, append, streamText, historyPage } = socketReceiver(sock);
  const showHistory = (workspaceId: string, messages: Message[], before?: number) =>
    historyPage(workspaceId, messages, { hasMore: false, before });
  const load = (workspaces: Workspace[], nextProjects = projects) =>
    receive({ type: "init", workspaces, projects: nextProjects, config });
  if (workspaces) {
    act(() => sock.open());
    load(workspaces);
  }
  const scroller = () => get(".messages");
  const gap = () => scrollGap(scroller());
  const jump = () => view.queryByRole("button", { name: /Jump to latest/ });
  return { view, sock, receive, append, streamText, showHistory, load, scroller, gap, jump };
}

function mountNarrowSidebar(active?: string) {
  const mounted = mount(undefined, active);
  const sidebar = get(".sidebar");
  sidebar.style.width = "307px";
  act(() => mounted.sock.open());
  mounted.load([]);
  return { ...mounted, sidebar };
}

function selectMobileWorker(name: string) {
  fireEvent.click(row(name)!);
  openMobileSidebar();
}

let touch = false;
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  FakeSocket.instances = [];
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  if (touch) await emulateTouch(false);
  touch = false;
});

const attentionWidths = [
  { name: "desktop 1280px", width: 1280 },
  { name: "mobile 390px", width: 390 },
];
const attentionViewports = attentionWidths.flatMap((viewport) =>
  themes.map((theme) => ({ ...viewport, theme })),
);
it.each(attentionViewports)(
  "keeps attention, Quiet and stable worker order ($name, $theme)",
  async ({ width, theme }) => {
    await themedViewport(width, 800, theme);
    let clock = NOW;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const silence = () => row("Running")?.querySelector(".session-silence");
    const asking = workspace("Asking", 1, { awaitsUser: true, unread: 1 });
    const done = workspace("Result", 2, { agents: [busyAgent()] });
    const running = workspace("Running", 3, {
      agents: [busyAgent(NOW - 119_875)],
    });
    const old = workspace("Read and idle", -1, { lastResult: "done" });
    const { view, receive, showHistory, append, load } = mount([lead, asking, done, running, old]);
    showHistory(lead.id, [frame(0)]);
    if (width < 768) openMobileSidebar();
    expect(order()).toEqual(["Running", "Result", "Asking"]);
    expect(cue("Asking")).toBe("Your turn");
    expect(row("Read and idle")).toBeNull();
    const idleToggle = view.getByRole("button", { name: "Show 1 folded session" });
    expect(idleToggle.textContent).toContain("... (1)");
    expect(idleToggle.getAttribute("aria-expanded")).toBe("false");
    expect(idleToggle.textContent).toContain("▸");
    expect(document.body.textContent).not.toContain("Idle / Done");
    expect(cue("Result")).toBeUndefined();
    expect(row("Running")?.querySelector(".task-status.running")).toBeTruthy();
    expect(silence()).toBeNull();
    clock = NOW + 125;
    await expect.poll(() => silence()?.textContent).toBe("Quiet");
    expect(silence()?.getAttribute("title")).toBe("No new events for 120s");
    expect(row("Running")?.textContent).not.toMatch(/thinking|stuck/i);

    const runningRow = row("Running")!;
    fireEvent.pointerDown(runningRow);
    append(frame(1, { status: "streaming", content: "" }), { workspaceId: done.id });
    receive({
      type: "stream_event",
      workspaceId: done.id,
      messageId: "m1",
      agentId: agent.id,
      streamAt: clock,
      event: { kind: "tool_use", content: "Read" },
    });
    expect(cue("Result")).toBeUndefined();
    receive({ type: "workspace_attention", workspaceId: done.id, lastResult: "done", unread: 1 });
    receive({ type: "agent_idle", workspaceId: done.id, agentId: agent.id });
    expect(cue("Result")).toBe("Unread result");
    expect(view.getByRole("status", { name: "Project: 1 need you · 1 unread" })).toBeTruthy();

    // A snapshot (as on reconnect) has the same cues without a local turn history.
    load([
      old,
      { ...running, queued: false },
      { ...done, agents: [agent], lastResult: "done", unread: 1 },
      asking,
      lead,
    ]);
    expect(cue("Asking")).toBe("Your turn");
    expect(cue("Result")).toBe("Unread result");
    expect(silence()?.textContent).toBe("Quiet");
    expect(silence()?.getAttribute("title")).toBe("No new events for 120s");
    const retryLabel = "Retrying (1/2 in 0s): 503 fixture service unavailable";
    const progressFrame = {
      type: "stream_event",
      workspaceId: running.id,
      messageId: "not loaded",
      agentId: agent.id,
      streamAt: clock,
    };
    receive({ ...progressFrame, retryLabel, event: { kind: "retry", content: retryLabel } });
    await expect.poll(() => silence()?.textContent).toBe("Retrying (attempt 1)");
    receive({
      ...progressFrame,
      retryLabel: null,
      event: { kind: "text_delta", content: "Progress" },
    });
    await expect.poll(silence).toBeNull();
    receive({ type: "agent_idle", workspaceId: running.id, agentId: agent.id });
    expect(row("Running")).toBe(runningRow);
    expect(order()).toEqual(["Running", "Result", "Asking"]);
    fireEvent.pointerUp(runningRow);
    append(frame(8, { kind: "user", status: "queued" }), { workspaceId: running.id, queued: true });
    expect(silence()?.textContent).toBe("Queued");
    expect(view.queryByRole("button", { name: /^Fold (?:idle|\(\+)/ })).toBeNull();
    receive({ type: "message_removed", workspaceId: running.id, messageId: "m8", queued: false });
    expect(silence()).toBeNull();
    // Merged Fold (+1) sits in the Idle (1) row instead of stacking a second toggle row.
    expect(document.querySelectorAll(".ws-idle-row")).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: "Fold (+1)" }));
    expect(order()).toEqual(["Result", "Asking"]);
    const foldedToggle = view.getByRole("button", { name: "Show 2 folded sessions" });
    expect(foldedToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(foldedToggle);
    expect(foldedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(foldedToggle.textContent).toContain("▸");
    expect(foldedToggle.textContent).not.toContain("▾");
    // Unfolded idle workers render below the Idle (2) disclosure row.
    const idleRow = foldedToggle.closest(".ws-idle-row")!;
    const unfolded = row("Read and idle")!;
    expect(box(unfolded).top).toBeGreaterThanOrEqual(box(idleRow).bottom - 1);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    for (const el of [get(".main-panel"), get(".sidebar")])
      expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
    const snapshot = collectSnapshot();
    expect(snapshot.elements.map((e) => e.selector)).toEqual(
      SNAPSHOT_SELECTORS.filter((s) => document.querySelector(s)),
    );
  },
);

it("keeps a constrained active project attention label ellipsized beside its actions", async () => {
  await page.viewport(390, 800);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  mount([
    lead,
    workspace("Asking", 1, { awaitsUser: true }),
    workspace("Failed", 2, { lastResult: "failed" }),
    workspace("Unread", 3, { lastResult: "done", unread: 1 }),
  ]);
  openMobileSidebar();
  const header = get(".ws-group-header.active");
  await hover(header);
  const pill = get(".ws-group-attention", header);
  const text = get(".clip", pill);
  expect(pill.textContent).toBe("1 need you · 1 failed · 1 unread");
  expect(box(pill).height).toBe(18);
  expect(text.clientWidth).toBeGreaterThan(0);
  expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
  expect(styleOf(text).textOverflow).toBe("ellipsis");
  const pillBox = box(pill);
  const textBox = box(text);
  const style = styleOf(pill);
  expect(textBox.left).toBeGreaterThanOrEqual(
    pillBox.left + Number.parseFloat(style.paddingLeft) - 1,
  );
  expect(textBox.right).toBeLessThanOrEqual(
    pillBox.right - Number.parseFloat(style.paddingRight) + 1,
  );
});

it("clears a failed row and project count on resume across live updates and a fresh snapshot", async () => {
  await page.viewport(1280, 800);
  const resumed = workspace("Resumed", 1, { lastResult: "failed", unread: 0 });
  const unread = workspace("Unread", 2, { unread: 1 });
  const { view, receive, load } = mount([lead, resumed, unread]);
  const expectProjectStatus = (status: string) => {
    expect(view.getByRole("status", { name: `Project: ${status}` })).toBeTruthy();
  };
  const running = () => row("Resumed")?.querySelector(".task-status.running");
  expect(cue("Resumed")).toBe("Failed");
  expectProjectStatus("1 failed · 1 unread");

  receive({ type: "agent_busy", workspaceId: resumed.id, agentId: agent.id, streamAt: NOW });
  expect(running()).toBeTruthy();
  expect(cue("Resumed")).toBeUndefined();
  receive({ type: "workspace_attention", workspaceId: resumed.id, unread: 0 });
  expect(cue("Resumed")).toBeUndefined();
  expectProjectStatus("1 unread");

  const expectCleared = () => {
    expect(running()).toBeNull();
    expect(cue("Resumed")).toBeUndefined();
    expectProjectStatus("1 unread");
  };
  receive({ type: "agent_idle", workspaceId: resumed.id, agentId: agent.id });
  expectCleared();
  load([lead, { ...resumed, agents: [agent], lastResult: undefined }, unread]);
  expectCleared();
});

it("prunes a saved fold after an authoritative empty init, not before it", async () => {
  await page.viewport(1280, 800);
  localStorage.setItem(FOLDED_IDLE_STORAGE_KEY, JSON.stringify(["deleted"]));
  const { sock, load } = mount();
  expect(JSON.parse(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)!)).toEqual(["deleted"]);
  act(() => sock.open());
  expect(JSON.parse(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)!)).toEqual(["deleted"]);
  load([], []);
  expect(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)).toBeNull();
});

it.each(attentionWidths)(
  "holds transcript width when a trace expands ($name)",
  async ({ width }) => {
    await page.viewport(width, 720);
    const { view, sock, receive, showHistory, jump } = mount([lead]);
    const subagent = {
      taskId: "trace",
      description: "Reviewer",
      status: "completed",
      transcriptRevision: 1,
    } as const;
    const trace = { kind: "subagent_start", content: "", subagent };
    showHistory(lead.id, [frame(1, { content: "Short reply", events: [trace] })]);
    const scroller = get(".messages");
    const geometry = () => [scroller.clientWidth, box(scroller).width, box(".message").right];
    await painted();
    expect(styleOf(scroller).scrollbarGutter).toBe("stable");
    expect(scroller.scrollHeight).toBe(scroller.clientHeight);
    const collapsed = geometry();
    fireEvent.click(view.getByRole("button", { name: "Expand subagent: Reviewer" }));
    const request = sock.frames().find((f) => f.type === "load_subagent_trace");
    expect(request).toBeDefined();
    receive({
      type: "subagent_trace_page",
      requestId: request!.requestId,
      events: [],
      start: 0,
      end: 0,
      totalEvents: 0,
      revision: 1,
      hasMore: false,
      truncated: false,
      result: "A line of trace details.\n\n".repeat(80),
    });
    await painted();
    expect(get(".subagent-item > .subagent-details .subagent-summary")).toBeTruthy();
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
    expect(geometry()).toEqual(collapsed);
    expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    fireEvent.click(view.getByRole("button", { name: "Collapse subagent" }));
    await painted();
    expect(jump()).toBeNull();
    expect(scroller.scrollTop).toBe(0);
    expect(geometry()).toEqual(collapsed);
  },
);

it("keeps the empty workspace prompt vertically centered in the scroller", async () => {
  await page.viewport(1280, 800);
  const { showHistory } = mount([lead]);
  showHistory(lead.id, []);
  await painted();
  const scroller = get(".messages");
  const padding = styleOf(scroller);
  expect(box(".messages .empty-state").height).toBeCloseTo(
    scroller.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom),
    0,
  );
});

it("reattaches at the bottom when the viewport grows without scrolling", async () => {
  await page.viewport(1280, 420);
  const { showHistory, jump } = mount([lead]);
  showHistory(lead.id, [
    frame(1, { content: "A transcript paragraph.\n\n".repeat(16) }),
    frame(2, { content: "Latest reply." }),
  ]);
  const scroller = get(".messages");
  await painted();
  expect(scroller.scrollTop).toBeGreaterThan(8);
  scroller.scrollTop = 0;
  await expect.poll(jump).not.toBeNull();
  const scroll = vi.fn();
  scroller.addEventListener("scroll", scroll);
  await page.viewport(1280, 1200);
  await expect.poll(jump).toBeNull();
  expect(scroller.scrollTop).toBe(0);
  expect(scroller.scrollHeight).toBe(scroller.clientHeight);
  expect(scroll).not.toHaveBeenCalled();
});

it("restores A's exact reading anchor after sending in B, without following new A messages", async () => {
  await page.viewport(1280, 800);
  const { view, sock, receive, showHistory, append, streamText, load, scroller, gap, jump } = mount(
    [lead, a, b],
    "A",
  );
  const history = Array.from({ length: 30 }, (_, index) => frame(index));
  showHistory(a.id, history);
  const offset = () => rowOffset(scroller(), get("#msg-m10"));
  expect(gap()).toBeLessThanOrEqual(1);
  scrollTo(scroller(), scroller().scrollTop + offset() + 17);
  const original = offset();
  expect(original).toBeCloseTo(-17, 0);
  fireEvent.click(row("B")!);
  showHistory(b.id, [frame(99, { content: "Session B" })]);
  const composer = get<HTMLTextAreaElement>(".chat-input");
  fireEvent.change(composer, { target: { value: "Please continue in B" } });
  fireEvent.click(within(get(".input-row")).getByRole("button", { name: "Send" }));
  await expect
    .poll(() => sock.frames().find((f) => f.type === "send_message"))
    .toMatchObject({ workspaceId: "B", content: "Please continue in B" });
  append(frame(30), { workspaceId: "A" });
  fireEvent.click(row("A")!);
  showHistory(a.id, [...history, frame(30)]);
  expect(offset()).toBeCloseTo(original, 0);
  append(frame(31, { status: "streaming", content: "" }), { workspaceId: "A" });
  const beforeGrowth = scroller().scrollHeight;
  streamText("m31", "Growing reply.\n\n".repeat(80), "A");
  await expect.poll(() => scroller().scrollHeight).toBeGreaterThan(beforeGrowth);
  await painted();
  expect(offset()).toBeCloseTo(original, 0);
  expect(jump()).not.toBeNull();
  const snapshot = collectSnapshot();
  expect(snapshot.activeTurn?.id).toBe("msg-m31");
  expect(snapshot.html).toContain('id="msg-m31"');
  expect(snapshot.html).not.toContain('id="msg-m10"');

  // A newer snapshot no longer overlaps the previously loaded window.
  // The original anchor must survive replacement, not just live appends.
  const disjoint = {
    type: "workspace_messages",
    workspaceId: "A",
    hasMore: true,
    messages: Array.from({ length: 50 }, (_, index) => frame(index + 50)),
  };
  receive(disjoint);
  expect(sock.frames()).toContainEqual(
    expect.objectContaining({
      type: "load_messages",
      workspaceId: "A",
      before: NOW + 50,
    }),
  );
  expect(document.getElementById("msg-m10")).toBeNull();
  // A reconnect invalidates the previous request; the same cursor is sent again.
  const olderRequests = () =>
    sock.frames().filter((f) => f.type === "load_messages" && f.before === NOW + 50).length;
  expect(olderRequests()).toBe(1);
  load([lead, a, b]);
  expect(olderRequests()).toBe(2);
  // Another latest-page reply can arrive before the outstanding older page.
  receive(disjoint);
  expect(olderRequests()).toBe(2);
  // Scrolling to the bottom while paging back to the anchor hides Jump to latest
  // only because m99 is in view — it must not reattach following.
  scroller().scrollTop = scroller().scrollHeight;
  fireEvent.scroll(scroller());
  expect(jump()).toBeNull();
  showHistory(
    a.id,
    Array.from({ length: 50 }, (_, index) => frame(index)),
    NOW + 50,
  );
  expect(offset()).toBeCloseTo(original, 0);
  const jumpButton = () => view.getByRole("button", { name: /Jump to latest/ });
  expect(jumpButton()).toBeTruthy();
  fireEvent.click(jumpButton());
  expect(gap()).toBeLessThanOrEqual(1);
  expect(jump()).toBeNull();
  fireEvent.click(row("B")!);
  fireEvent.click(row("A")!);
  expect(gap()).toBeLessThanOrEqual(1);
});

async function mountTallTranscript(count: number, tail: Message, workspaces = [lead, a]) {
  await page.viewport(1280, 720);
  const mounted = mount(workspaces, "A");
  const earlier = Array.from({ length: count }, (_, i) => frame(i));
  mounted.showHistory(a.id, [...earlier, { ...tail, content: tallContent.join("\n\n") }]);
  await painted();
  return mounted;
}

it("hides Jump to latest while reading a tall latest message without yanking on stream updates", async () => {
  const { showHistory, streamText, scroller, gap, jump } = await mountTallTranscript(
    8,
    frame(10, { status: "streaming" }),
    [lead, a, b],
  );
  expect(gap()).toBeLessThanOrEqual(1);

  // Scroll up > 150px inside the tall latest message so auto-follow disengages,
  // while keeping the top/middle of the latest message inside the viewport.
  const tallEl = get("#msg-m10");
  scrollTo(scroller(), scroller().scrollTop + rowOffset(scroller(), tallEl) + 120);
  await painted();

  expect(gap()).toBeGreaterThan(150);
  expect(jump()).toBeNull();

  // Streaming appends to that tall latest message must NOT yank scrollTop down.
  const lockedTop = scroller().scrollTop;
  const beforeGrowth = scroller().scrollHeight;
  streamText("m10", "\n\nMore streaming paragraphs.\n\n".repeat(12), a.id);
  await expect.poll(() => scroller().scrollHeight).toBeGreaterThan(beforeGrowth);
  await painted();

  expect(scroller().scrollTop).toBe(lockedTop);
  expect(jump()).toBeNull();

  // Switching away and back preserves the reading position without showing Jump to latest.
  fireEvent.click(row("B")!);
  showHistory(b.id, [frame(99, { content: "Session B" })]);
  fireEvent.click(row("A")!);
  await painted();
  expect(scroller().scrollTop).toBeCloseTo(lockedTop, 0);
  expect(jump()).toBeNull();
});

it("shows Jump to latest immediately when a new message arrives below a tall message being read", async () => {
  const { append, scroller, gap, jump } = await mountTallTranscript(1, frame(10));
  const tallEl = get("#msg-m10");
  scrollTo(scroller(), scroller().scrollTop + rowOffset(scroller(), tallEl) + 80);
  await painted();

  expect(gap()).toBeGreaterThan(150);
  expect(jump()).toBeNull();
  const readingTop = scroller().scrollTop;

  // A new message arrives below the tall message: now the latest message is off-screen.
  append(frame(11, { status: "streaming", content: "Newer message below viewport." }), {
    workspaceId: a.id,
  });
  await expect.poll(jump).not.toBeNull();
  expect(scroller().scrollTop).toBe(readingTop);

  // Clicking Jump to latest scrolls to the bottom and hides the button.
  fireEvent.click(jump()!);
  expect(gap()).toBeLessThanOrEqual(1);
  expect(jump()).toBeNull();
});

it("toggles Jump to latest when scrolling above a tall latest message and back into it", async () => {
  const { streamText, scroller, gap, jump } = await mountTallTranscript(
    12,
    frame(12, { status: "streaming" }),
  );
  // Scroll up into older history so the latest message is completely below the viewport.
  scrollTo(scroller(), 0);
  await expect.poll(jump).not.toBeNull();
  expect(box("#msg-m12").top).toBeGreaterThanOrEqual(box(scroller()).bottom);

  // Scroll back down until the top of the tall latest message enters the viewport,
  // still well above the very bottom of the transcript.
  scroller().scrollTop += box("#msg-m12").top - box(scroller()).bottom + 100;
  fireEvent.scroll(scroller());
  await expect.poll(jump).toBeNull();
  expect(gap()).toBeGreaterThan(150);

  // Streaming still does not yank the reader who hasn't returned to the very bottom.
  const midTop = scroller().scrollTop;
  const beforeGrowth = scroller().scrollHeight;
  streamText("m12", "\n\nTail extension.\n\n".repeat(10), a.id);
  await expect.poll(() => scroller().scrollHeight).toBeGreaterThan(beforeGrowth);
  await painted();
  expect(scroller().scrollTop).toBe(midTop);
  expect(jump()).toBeNull();
});

it("keeps 307px project headers readable with right-aligned status, centered Archive pill, and one-click worker archive", async () => {
  await page.viewport(1280, 800);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const agentTeam = makeProject("at", {
    name: "agent-team",
    root: "/repo/agent-team",
    createdAt: NOW,
    leadWorkspaceId: "at-lead",
  });
  const makeLead = (over?: Partial<Workspace>) => projectLead(agentTeam, 0, over);
  const makeWorker = (id: string, order: number, over?: Partial<Workspace>) =>
    workspace(id, order, { projectLink: { projectId: agentTeam.id, role: "worker" }, ...over });

  const { view, sock, load } = mountNarrowSidebar("at-lead");
  const loadProject = (...workspaces: Workspace[]) => load(workspaces, [agentTeam]);

  const header = () => get(".ws-group-project");
  const label = () => get(".ws-group-project .ws-group-label");
  const status = () => get(".ws-group-project .ws-group-status");
  const actions = () => get(".ws-group-project .ws-group-actions");

  // Case 1: 1 need you on header aligns flush with Your turn on the worker row,
  // and agent-team stays unclipped at 307px.
  const waitingWorker = makeWorker("Worker A", 1, { awaitsUser: true });
  const idleWorker = makeWorker("Worker Idle", 2);
  const runningWorker = makeWorker("Worker Busy", 3, {
    agents: [busyAgent()],
  });
  loadProject(makeLead(), waitingWorker, idleWorker, runningWorker);

  const expectReadableLabel = () => {
    expect(label().scrollWidth).toBeLessThanOrEqual(label().clientWidth);
    expect(box(label()).width).toBeGreaterThan(60);
    expect(box(header()).right - box(status()).right).toBeLessThanOrEqual(10);
  };
  expectReadableLabel();
  const workerCue = get(".session-attention", row("Worker A")!);
  expect(Math.abs(box(status()).right - box(workerCue).right)).toBeLessThanOrEqual(1);
  // Hidden actions must not reserve dead width on pointer devices.
  expect(styleOf(actions())).toMatchObject({ pointerEvents: "none", opacity: "0" });

  // Hover reveals +, Archive, × cleanly beside the status without moving or resizing the header.
  const labelLeftBefore = box(label()).left;
  const headerHeightBefore = box(header()).height;
  await hover(header());
  await expect.poll(() => styleOf(actions()).opacity).toBe("1");
  const expectRevealedActions = () => {
    expect(styleOf(actions()).pointerEvents).toBe("auto");
    expect(styleOf(status()).visibility).toBe("visible");
    expect(box(status()).right).toBeLessThanOrEqual(box(actions()).left + 1);
  };
  expectRevealedActions();
  expect(box(label()).left).toBe(labelLeftBefore);
  expect(box(header()).height).toBe(headerHeightBefore);

  // Archive pill text is vertically centered inside its rounded border.
  const archivePill = get(".ws-group-project .ws-group-archive");
  // Flex items blockify inline-flex to flex in computed styles.
  expect(styleOf(archivePill)).toMatchObject({
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  });
  const pillCenter = centerY(box(archivePill));
  const textCenter = centerY(contentsRange(archivePill).getBoundingClientRect());
  expect(Math.abs(textCenter - pillCenter)).toBeLessThanOrEqual(1.5);

  // Move pointer away, then verify keyboard focus reveals actions beside status cleanly.
  await hover(get(".sidebar-header"));
  await expect.poll(() => styleOf(actions()).opacity).toBe("0");
  archivePill.focus();
  expect(styleOf(actions()).opacity).toBe("1");
  expectRevealedActions();
  archivePill.blur();

  // Case 2: Quiet / Queued / Retrying on lead header keep agent-team unclipped and right-aligned.
  const retrying = busyAgent(NOW, { retryLabel: "Retrying (1/2 in 5s): 503" });
  const leadCases: Array<[Partial<Workspace>, string]> = [
    [{ queued: true }, "Queued"],
    [{ agents: [busyAgent(NOW - 150_000)] }, "Quiet"],
    [{ agents: [retrying] }, "Retrying (attempt 1)"],
  ];
  for (const [leadPatch, expectedText] of leadCases) {
    loadProject(makeLead(leadPatch), idleWorker);
    expect(status().textContent).toBe(expectedText);
    expectReadableLabel();
  }

  // Case 3: When idle.length === 0 && foldable.length > 0, show compact Fold (M)
  // that folds into ▸ ... (M), and verify one-click Archive on eligible worker rows.
  loadProject(makeLead(), idleWorker, runningWorker);
  const foldIdleBtn = view.getByRole("button", { name: "Fold (1)" });
  expect(foldIdleBtn).toBeTruthy();

  // Running worker must NOT offer Archive session; idle worker MUST.
  expect(row("Worker Busy")!.querySelector(".task-archive")).toBeNull();
  const archiveWorkerBtn = row("Worker Idle")!.querySelector<HTMLButtonElement>(".task-archive")!;
  expect(archiveWorkerBtn).not.toBeNull();
  expect(archiveWorkerBtn.getAttribute("aria-label")).toBe("Archive session");
  fireEvent.click(archiveWorkerBtn);
  expect(sock.frames()).toContainEqual({
    type: "archive_workspace",
    workspaceId: "Worker Idle",
  });

  // Clicking Fold (1) collapses into ▸ ... (1).
  fireEvent.click(foldIdleBtn);
  expect(view.getByRole("button", { name: "Show 1 folded session" })).toBeTruthy();
  expect(view.queryByRole("button", { name: /^Fold (?:idle|\(\+)/ })).toBeNull();
});

it("keeps Quiet unclipped, hit-testable on long project names, and reachable via pointer hover and Tab navigation", async () => {
  await page.viewport(1280, 800);
  let clock = NOW;
  vi.spyOn(Date, "now").mockImplementation(() => clock);

  const longProj = makeProject("proj", {
    name: "very-long-project-name-for-narrow-sidebar-regression",
    root: "/repo/long",
    createdAt: NOW,
  });
  const quietLead = projectLead(longProj, 0, {
    git: { branch: "feat/sidebar-header-layout", dirty: 0, ahead: 0, behind: 0 },
    agents: [busyAgent(NOW - 120_000)],
  });
  const quietWorker = workspace("QuietWorker", 1, {
    agents: [busyAgent(NOW - 120_000)],
  });
  const { sidebar, load } = mountNarrowSidebar();
  load([quietLead, quietWorker], [longProj]);

  const leadHeader = get(".ws-group-project");
  const leadQuiet = get(".session-silence-quiet", leadHeader);
  const leadActions = get(".ws-group-actions", leadHeader);
  const workerRow = row("QuietWorker")!;
  const workerQuiet = get(".session-silence-quiet", workerRow);
  const workerHover = get(".task-hover", workerRow);
  const quietCues = [
    { trigger: leadHeader, badge: leadQuiet, actions: leadActions },
    { trigger: workerRow, badge: workerQuiet, actions: workerHover },
  ];
  for (const { badge } of quietCues) {
    expect(badge.textContent).toBe("Quiet");
    expect(badge.getAttribute("title")).toBe("No new events for 120s");
  }
  clock = NOW + 30_000;

  // Hover each trigger and then its Quiet badge while the actions are revealed.
  for (const { trigger, badge, actions } of quietCues) {
    await hover(trigger);
    await expect.poll(() => styleOf(actions).opacity).toBe("1");
    await hover(badge);
    const { left, top, width, height, right } = box(badge);
    expect(styleOf(badge).visibility).toBe("visible");
    expect(badge.scrollWidth).toBeLessThanOrEqual(badge.clientWidth);
    expect(width).toBeGreaterThan(20);
    expect(right).toBeLessThanOrEqual(box(actions).left + 1);
    expect(document.elementFromPoint(left + width / 2, top + height / 2)).toBe(badge);
    await expect.poll(() => badge.getAttribute("title")).toBe("No new events for 150s");
  }

  // Keyboard Tab navigation reaches both Quiet badges, refreshes elapsed detail,
  // displays a visible role="tooltip" inside the sidebar, and dismisses on Escape.
  clock = NOW + 45_000;
  const sidebarBox = box(sidebar);
  const tabTo = async (target: HTMLElement, maxTabs = 12) => {
    for (let i = 0; i < maxTabs && document.activeElement !== target; i += 1) {
      await userEvent.tab();
    }
    expect(document.activeElement).toBe(target);
  };

  get(".ws-group-toggle", leadHeader).focus();
  await tabTo(leadQuiet);
  const leadFocus = styleOf(leadQuiet);
  expect(leadHeader.classList.contains("active")).toBe(true);
  expect(leadFocus.outlineColor).toBe("rgb(255, 255, 255)");
  expect(
    contrastOf(leadFocus.outlineColor, [styleOf(leadHeader).backgroundColor]),
  ).toBeGreaterThanOrEqual(3);
  async function expectQuietTooltip(badge: HTMLElement) {
    const tip = badge.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(tip).not.toBeNull();
    expect(tip.textContent).toBe("No new events for 165s");
    expect(badge.getAttribute("aria-describedby")).toBe(tip.id);
    const { width, left, right } = box(tip);
    expect(width).toBeGreaterThan(0);
    expect(left).toBeGreaterThanOrEqual(sidebarBox.left);
    expect(right).toBeLessThanOrEqual(sidebarBox.right);
    await userEvent.keyboard("{Escape}");
    expect(badge.querySelector('[role="tooltip"]')).toBeNull();
  }
  await expectQuietTooltip(leadQuiet);

  // Tab from the project header actions into the quiet worker's Quiet badge.
  get(".task-delete", leadHeader).focus();
  await tabTo(workerQuiet);
  await expectQuietTooltip(workerQuiet);
});

it.each(themes)("distinguishes status dots across app surfaces (%s)", async (theme) => {
  await themedViewport(1280, 800, theme);
  vi.spyOn(Date, "now").mockReturnValue(NOW);

  const resolveColor = (cssVar: string) => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = `var(${cssVar})`;
    document.body.append(probe);
    const color = styleOf(probe).backgroundColor;
    probe.remove();
    return color;
  };
  const accent = resolveColor("--accent");
  const purple = resolveColor("--purple");
  const muted = resolveColor("--text-muted");
  const onSolid = resolveColor("--on-solid");
  const expectPulsingDot = (dot: HTMLElement, color: string, selected = false) => {
    const style = styleOf(dot);
    expect(style).toMatchObject({
      backgroundColor: color,
      animationName: selected ? "active-row-pulse" : "pulse",
      animationIterationCount: "infinite",
    });
    // Seek to a known frame. The selected-row pulse changes scale, never color or opacity.
    for (const animation of dot.getAnimations()) {
      animation.pause();
      animation.currentTime = selected ? 750 : 0;
    }
    if (selected) expect(styleOf(dot).backgroundColor).toBe(color);
    expect(styleOf(dot).opacity).toBe("1");
  };

  const states = [
    { state: "working", key: "work", title: "Working", offset: 5 },
    { state: "waiting", key: "wait", title: "Waiting", offset: 10 },
    { state: "sleeping", key: "sleep", title: "Sleeping", offset: 20 },
  ] as const;
  const dotCases = states.map(({ state, key, title, offset }, index) => {
    const stateProject = makeProject(`proj-${key}`, {
      name: `${title}Proj`,
      root: `/repo/${key}`,
      createdAt: NOW + offset,
      leadWorkspaceId: `${key}-lead`,
    });
    const working = state === "working";
    const agents = [working ? busyAgent(NOW, { state }) : { ...agent, state }];
    const worker = workspace(working ? "BusyCue" : title, index + 1, {
      agents,
      ...(working && { awaitsUser: true }),
    });
    return {
      state,
      stateProject,
      worker,
      projectLead: projectLead(stateProject, offset + 1, { agents }),
    };
  });
  const idleWorker = workspace("IdleWorker", 4, {
    lastResult: "done",
    unread: 1,
    queued: false,
    agents: [{ ...agent, busy: false, state: "idle" }],
  });
  const { view, receive, load } = mount([]);
  load(
    [
      lead,
      ...dotCases.map(({ worker }) => worker),
      idleWorker,
      ...dotCases.map((item) => item.projectLead),
    ],
    [project, ...dotCases.map((item) => item.stateProject)],
  );

  // Open Agents panel on the project lead so all project workers render together.
  fireEvent.click(view.getByRole("button", { name: /^Agents/ }));

  const expectSteadyDot = (dot: HTMLElement, backgroundColor: string) =>
    expect(styleOf(dot)).toMatchObject({ backgroundColor, animationName: "none" });
  const statusDot = (element: HTMLElement) => get(".task-status", element);
  const combinedHeader = projectHeaderFor("Project");
  const combinedHeaderDot = statusDot(combinedHeader);

  // The attention summary does not hide the selected lead's opaque scale pulse.
  expect(combinedHeader.querySelector(".ws-group-attention")?.textContent).toContain("1 need you");
  expect(combinedHeaderDot.classList.contains("running")).toBe(true);
  expect(cue("BusyCue")).toBe("Your turn");
  for (const { worker, stateProject, state } of dotCases) {
    const workerDot = statusDot(row(worker.id)!);
    const headerDot = statusDot(projectHeaderFor(stateProject.name));
    const statusClass = state === "working" ? "running" : state;
    for (const dot of [workerDot, headerDot])
      expect(dot.classList.contains(statusClass)).toBe(true);
    for (const dot of [workerDot, headerDot, get(`.ap-dot.ss-${state}`)]) {
      if (state === "sleeping") {
        expectSteadyDot(dot, purple);
      } else {
        expectPulsingDot(dot, state === "working" ? accent : purple);
      }
    }
    if (state === "working") expectPulsingDot(combinedHeaderDot, onSolid, true);
  }

  const [runningDot, waitingDot, sleepingDot] = dotCases.map(({ worker }) =>
    statusDot(row(worker.id)!),
  );
  const idleDot = statusDot(row("IdleWorker")!);
  // Idle: muted steady dot, eligible for Archive until agent_busy arrives.
  expect(idleDot.classList.contains("idle")).toBe(true);
  expectSteadyDot(idleDot, muted);
  expect(styleOf(idleDot).opacity).toBe("0.5");
  expect(row("IdleWorker")!.querySelector(".task-archive")).not.toBeNull();
  fireEvent.click(row("IdleWorker")!);
  expect(styleOf(idleDot)).toMatchObject({ backgroundColor: "rgba(0, 0, 0, 0)", opacity: "1" });
  expect(styleOf(idleDot).boxShadow).not.toBe("none");

  // Regression: agent_busy arriving before agent_state restores an opaque selected-row pulse.
  receive({ type: "agent_busy", workspaceId: "IdleWorker", agentId: agent.id, streamAt: NOW });
  const startingDot = statusDot(row("IdleWorker")!);
  expect(startingDot.classList.contains("running")).toBe(true);
  expect(row("IdleWorker")!.classList.contains("task-item-active")).toBe(true);
  expect(row("IdleWorker")!.querySelector(".task-archive")).toBeNull();
  expectPulsingDot(startingDot, onSolid, true);

  // Chat Header retains hue; selected rows distinguish state without fading their marks.
  fireEvent.click(row("BusyCue")!);
  expectPulsingDot(runningDot, onSolid, true);
  expectPulsingDot(get(".agent-status-dot.agent-status-busy"), accent);

  fireEvent.click(row("Waiting")!);
  expectSteadyDot(waitingDot, onSolid);
  expectPulsingDot(get(".agent-status-dot.agent-status-waiting"), purple);

  fireEvent.click(row("Sleeping")!);
  expectSteadyDot(sleepingDot, onSolid);
  expect(styleOf(sleepingDot).borderTopLeftRadius).toBe("2px");
  expectSteadyDot(get(".agent-status-dot.agent-status-sleeping"), purple);
});

it.each(themes)("keeps selected row cues and actions readable (%s)", async (theme) => {
  await themedViewport(1280, 800, theme);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const isolated = workspace("Isolated", 5, {
    projectLink: { projectId: project.id, role: "worker", isolated: true },
  });
  const sealedProj = sealedProject("sealed-project");
  const sealedLead = projectLead(sealedProj, 11);
  mount([lead, isolated, sealedLead], "Isolated", [project, sealedProj]);

  const selected = row("Isolated")!;
  expect(selected.classList.contains("active")).toBe(true);
  const role = get(".task-role-tag", selected);
  expect(role.textContent).toBe("isolated");
  const roleFloor = theme === "light" ? 3 : 4.5;
  expect(foregroundContrast(role, [selected])).toBeGreaterThanOrEqual(roleFloor);

  const archive = get(".task-archive", selected);
  const expectReadableAction = (element: HTMLElement) =>
    expect(foregroundContrast(element, [row("Isolated")!, element])).toBeGreaterThanOrEqual(4.5);
  // Rest, pointer hover and keyboard reveal all use a contrast-safe glass surface.
  expectReadableAction(archive);
  const restingBackground = styleOf(archive).backgroundColor;
  await hover(selected);
  await hover(archive);
  await expect.poll(() => styleOf(archive).opacity).toBe("1");
  expect(styleOf(archive).backgroundColor).not.toBe(restingBackground);
  expectReadableAction(archive);
  await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  archive.focus();
  await expect.poll(() => styleOf(get(".task-hover", selected)).opacity).toBe("1");
  expectReadableAction(archive);

  const sealedHeader = projectHeaderFor("SealedProj", ".ws-group-header.ws-group-project");
  fireEvent.click(sealedHeader);
  expect(sealedHeader.classList.contains("active")).toBe(true);
  const sealed = get(".ws-group-sealed", sealedHeader);
  expect(foregroundContrast(sealed, [sealedHeader, sealed])).toBeGreaterThanOrEqual(4.5);

  // Touch has no hover: the same selected-row action stays visible and readable at rest.
  touch = true;
  await emulateTouch(true);
  await page.viewport(390, 800);
  openMobileSidebar();
  selectMobileWorker("Isolated");
  const touchRow = row("Isolated")!;
  const touchArchive = get(".task-archive", touchRow);
  const touchDelete = get(".task-delete", touchRow);
  await expect.poll(() => styleOf(touchArchive).opacity).toBe("1");
  for (const control of [touchArchive, touchDelete]) {
    expect(box(control)).toMatchObject({ width: 22, height: 18 });
  }
  expectReadableAction(touchArchive);
});

// Headless Chromium may keep hover disabled after touch emulation is turned off.
it("keeps selected worker cues visible on hover-none touch devices, including sealed workers with no actions", async () => {
  touch = true;
  await emulateTouch(true);
  await page.viewport(390, 800);
  expect(matchMedia("(hover: none)").matches).toBe(true);
  vi.spyOn(Date, "now").mockReturnValue(NOW);

  const sealedProj = sealedProject("sealed-proj");
  const quietWorker = workspace("TouchQuiet", 1, {
    agents: [busyAgent(NOW - 150_000)],
  });
  const sealedLead = projectLead(sealedProj, 11);
  const sealedWorker = workspace("SealedCue", 12, {
    projectLink: { projectId: sealedProj.id, role: "worker" },
    awaitsUser: true,
  });

  const { load } = mount([]);
  load([lead, quietWorker, sealedLead, sealedWorker], [project, sealedProj]);

  // Open mobile sidebar, select the quiet worker (closes drawer), then reopen sidebar.
  openMobileSidebar();
  selectMobileWorker("TouchQuiet");

  const activeQuietRow = row("TouchQuiet")!;
  expect(activeQuietRow.classList.contains("active")).toBe(true);
  const quietBadge = get(".session-silence", activeQuietRow);
  const quietHover = get(".task-hover", activeQuietRow);
  expect(quietBadge.textContent).toBe("Quiet");
  expect(styleOf(quietBadge).visibility).toBe("visible");
  expect(box(quietBadge).width).toBeGreaterThan(0);
  expect(styleOf(quietHover).opacity).toBe("1");
  expect(box(quietBadge).right).toBeLessThanOrEqual(box(quietHover).left + 1);

  // Select the sealed worker (which has neither Archive nor Delete), reopen sidebar, and verify its cue stays visible.
  selectMobileWorker("SealedCue");
  const activeSealedRow = row("SealedCue")!;
  expect(activeSealedRow.classList.contains("active")).toBe(true);
  expect(activeSealedRow.querySelector(".task-archive")).toBeNull();
  expect(activeSealedRow.querySelector(".task-delete")).toBeNull();
  expect(styleOf(activeSealedRow.querySelector(".task-hover")!).display).toBe("none");
  const sealedCue = get(".session-attention", activeSealedRow);
  expect(sealedCue.textContent).toBe("Your turn");
  expect(styleOf(sealedCue).visibility).toBe("visible");
  expect(box(sealedCue).width).toBeGreaterThan(0);
});
