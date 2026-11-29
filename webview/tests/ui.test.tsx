import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, fireEvent } from "@testing-library/react";
import { EventItem, BannerItem } from "../src/chat/messages";
import { Sidebar, SidebarProps, SystemStatusPanel } from "../src/sidebar/Sidebar";
import { ConfirmDialog } from "../src/workspace/dialogs";
import type { Message, StreamEvent, Workspace, SystemStatus } from "../src/state/useServer";
import { formatPiToolUse } from "../../service/src/session/pi-tool-format";
import { applyEventsToMessage } from "../src/state/stream";
import { agent as makeAgent, message, workspace } from "./helpers/fixtures";
import { sidebarProps, stubHealth } from "./helpers/sidebar";
import { advanceTime, event as ev, messageView } from "./helpers/appTestKit";

const agent = makeAgent("a1", { name: "Alice", model: "claude-fable-5-1", avatar: "🤖" });
const viewMessage = messageView([agent]);
const viewEvent = (event: StreamEvent, onLoadDetails?: () => void) => (
  <EventItem ev={event} onLoadDetails={onLoadDetails} />
);
const viewBanner = (kind: string, content: string, level?: StreamEvent["level"]) => (
  <BannerItem ev={ev(kind, level === undefined ? { content } : { level, content })} />
);
const tool = (name: string, args: Parameters<typeof formatPiToolUse>[1]) =>
  ev("tool_use", formatPiToolUse(name, args));
const viewTool = (fields: Partial<StreamEvent>, onLoadDetails?: () => void) =>
  viewEvent(ev("tool_use", fields), onLoadDetails);
const turn = (id: string, fields: Partial<Message> = {}) =>
  message(id, { agentId: "a1", timestamp: 0, ...fields });
const streaming = (id: string, fields: Partial<Message> = {}) =>
  turn(id, { status: "streaming", events: [], ...fields });
const readAtStart = ev("tool_use", { toolName: "Read", content: "**Read** `a`", contentOffset: 0 });

describe("EventItem", () => {
  it("opens a summarized result, then displays the body without reloading full details", () => {
    const load = vi.fn();
    const call = { toolName: "Read", content: "**Read** `a.ts`" };
    const view = render(viewTool({ ...call, resultLength: 12000 }, load));
    fireEvent.click(view.getByText(/^Result · 12k chars/));
    expect(load).toHaveBeenCalledOnce();
    expect(view.container.querySelector(".event-result")).toBeNull();
    view.rerender(viewTool({ ...call, toolResult: "file body" }, load));
    expect(view.getByText("file body")).toBeTruthy();
    expect(load).toHaveBeenCalledOnce();
  });

  it.each([
    [tool("bash", { command: "npm test", timeout: 30 }), "npm test", "bash"],
    [tool("edit", { path: "a.ts", edits: [{ oldText: "old", newText: "new" }] }), "+ new", "diff"],
    [tool("write", { path: "notes.md", content: "```sh\necho hello\n```" }), "```sh", ""],
    [tool("grep", { pattern: "needle", path: "src\nlog" }), '"path": "src\\nlog"', "json"],
    [tool("mcp__docs__search", { query: "pi" }), '"query": "pi"', "json"],
  ])("renders $toolName body without treating it as the summary", (event, body, lang) => {
    const { container } = render(viewEvent(event));
    expect(
      container.querySelector(`.event-content pre code${lang ? `.language-${lang}` : ""}`)
        ?.textContent,
    ).toContain(body);
  });

  it("renders Bash timeout beside elapsed duration without a standalone summary", () => {
    const event = { ...tool("bash", { command: "npm test", timeout: 10 }), durationMs: 1200 };
    const { container } = render(viewEvent(event));
    expect(container.querySelector(".event-time")?.textContent).toBe("1.2s");
    expect(container.querySelector(".event-timeout")?.textContent).toBe(" / 10s");
    expect(container.querySelector(".event-timeout")?.getAttribute("title")).toBe("Timeout: 10s");
    expect(container.querySelector(".event-row")?.textContent).toContain("1.2s / 10s");
    expect(container.querySelector(".event-summary-line")).toBeNull();
    expect(container.querySelector(".event-summary-line .copy-btn")).toBeNull();
  });

  it("uses max Bash timeout before an elapsed duration is available", () => {
    const { container } = render(viewEvent(tool("bash", { command: "npm test", timeout: 10 })));
    expect(container.querySelector(".event-time")).toBeNull();
    expect(container.querySelector(".event-timeout")?.textContent).toBe("max 10s");
    expect(container.querySelector(".event-timeout")?.getAttribute("title")).toBe("Timeout: 10s");
    expect(container.querySelector(".event-summary-line")).toBeNull();
  });

  it("moves a legacy persisted Bash timeout inline without the structured field", () => {
    const event = ev("tool_use", {
      toolName: "bash",
      content: "**Bash** timeout 10s\n```bash\nnpm test\n```",
      durationMs: 1200,
    });
    const { container } = render(viewEvent(event));
    expect(container.querySelector(".event-row")?.textContent).toContain("1.2s / 10s");
    expect(container.querySelector(".event-summary-line")).toBeNull();
    expect(container.querySelector(".event-content")?.textContent).toBe("npm test\n");
    expect(container.querySelector(".event-content")?.textContent).not.toContain("timeout");
  });

  it("recognizes exponent notation in a legacy Bash timeout without duplicating its heading", () => {
    const event = ev("tool_use", {
      toolName: "bash",
      content: "**Bash** timeout 1e+21s\n```bash\nnpm test\n```",
      durationMs: 1200,
    });
    const { container } = render(viewEvent(event));
    expect(container.querySelector(".event-row")?.textContent).toContain("1.2s / 1e+21s");
    expect(container.querySelector(".event-content")?.textContent).toBe("npm test\n");
  });

  it("renders a path-only Pi Edit without an empty diff or a separate heading", () => {
    const event = tool("edit", { path: "a.ts", edits: [] });
    const { container } = render(viewEvent(event));
    expect(container.querySelector(".event-summary-line code")?.textContent).toBe("a.ts");
    expect(container.querySelector(".event-content")).toBeNull();
  });

  it("keeps a Markdown Setext heading even when its text matches the tool chip", () => {
    const event = ev("tool_use", { toolName: "Bash", content: "**Bash**\n===\n\nCommand notes" });
    const { container } = render(viewEvent(event));
    expect(container.querySelector(".event-content h1")?.textContent).toBe("Bash");
    expect(container.querySelector(".event-content p")?.textContent).toBe("Command notes");
  });

  it("keeps a tool heading above a line that only resembles a backtick fence", () => {
    const event = ev("tool_use", { toolName: "Bash", content: "**Bash**\n```not a `fence`" });
    const { container } = render(viewEvent(event));
    expect(container.querySelector(".event-content strong")?.textContent).toBe("Bash");
    expect(container.querySelector(".event-content pre")).toBeNull();
  });
});

describe("BannerItem folding", () => {
  it("folds a scheduled prompt until opened, and shows a fired wake-up immediately", () => {
    const view = render(
      viewBanner("notice", "Wake up in 25m — watch CI\n\n> Check the report.", "schedule"),
    );
    expect(view.getByText("Scheduled")).toBeTruthy();
    expect(view.queryByText("Check the report.")).toBeNull();
    fireEvent.click(view.getByText("more"));
    expect(view.getByText("Check the report.")).toBeTruthy();
    fireEvent.click(view.getByText("less"));
    expect(view.queryByText("Check the report.")).toBeNull();
    view.rerender(viewBanner("notice", "Scheduled wake-up: check CI", "wakeup"));
    expect(view.getByText("Woke up")).toBeTruthy();
    expect(view.queryByText("more")).toBeNull();
  });
});

it("replaces the retry banner and removes it when the turn recovers or fails", () => {
  const initial = streaming("m1", { events: [ev("retry", { content: "Retrying (1/3)" })] });
  const view = render(viewMessage(initial));
  const updated = applyEventsToMessage(initial, [ev("retry", { content: "Retrying (2/3)" })]);
  view.rerender(viewMessage(updated));
  expect(view.queryByText("Retrying (1/3)")).toBeNull();
  expect(view.getByText("Retrying (2/3)")).toBeTruthy();
  for (const event of [
    ev("retry"),
    ev("text_delta", { content: "Recovered" }),
    ev("error", { content: "Failed" }),
  ]) {
    view.rerender(viewMessage(applyEventsToMessage(updated, [event])));
    expect(view.queryByText(/Retrying/)).toBeNull();
    if (event.content) expect(view.getByText(event.content)).toBeTruthy();
  }
});

describe("streaming turn footer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const msg = (over?: Partial<Message>) => streaming("m1", over);
  const view = (fields: Partial<Message>) => viewMessage(msg(fields));
  const footer = (c: HTMLElement) => c.querySelector(".turn-footer");
  it("keeps the older qualifying parallel call visible until the new one qualifies", () => {
    const first = { ...readAtStart, toolUseId: "read", startedAt: Date.now() - 4000 };
    const second = ev("tool_use", { toolName: "Bash", toolUseId: "bash", startedAt: Date.now() });
    const waitingSince = Date.now() - 45_000;
    const { container, rerender } = render(view({ events: [second], waitingSince }));
    expect(footer(container)).toBeNull();
    rerender(view({ events: [first, second], waitingSince }));
    expect(footer(container)?.textContent).toMatch(/^Read/);
    advanceTime(4_000);
    expect(footer(container)?.textContent).toMatch(/^Bash/);
    rerender(view({ status: "done", waitingSince }));
    expect(footer(container)).toBeNull();
  });

  it("rechecks a wait deadline if the wall clock moved backward", () => {
    vi.setSystemTime(10_000);
    const clock = vi.spyOn(Date, "now");
    try {
      const { container } = render(view({ waitingSince: 10_000 }));
      clock.mockImplementation(() => new Date().getTime() - 1_000);
      advanceTime(15_000);
      expect(footer(container)).toBeNull();
      advanceTime(1_000);
      expect(footer(container)?.textContent).toBe("No new events for 15s");
    } finally {
      clock.mockRestore();
    }
  });
});

const SIDEBAR_NOW = 1_800_000_000_000;
const sidebarWorkspace = (id: string, fields: Partial<Workspace> = {}) =>
  workspace(id, {
    git: null,
    pr: null,
    createdAt: SIDEBAR_NOW - 1000,
    lastMessageAt: SIDEBAR_NOW - 1000,
    ...fields,
  });
const sidebarFixture = (fields: Partial<SidebarProps>) =>
  sidebarProps({ now: SIDEBAR_NOW, ...fields }, () => vi.fn());

describe("Sidebar archived section", () => {
  const props = sidebarFixture({
    workspaces: [
      sidebarWorkspace("live"),
      sidebarWorkspace("dusty", { archivedAt: SIDEBAR_NOW - 1 }),
    ],
    activeWsId: "live",
  });

  it("hides Clear until opened and routes selection and Clear to the correct scope", () => {
    const { container, getByTitle, queryByTitle } = render(<Sidebar {...props} />);
    const title = "Delete the archived workspaces that belong to no project";
    expect(queryByTitle(title)).toBeNull();
    fireEvent.click(container.querySelector(".ws-archived-header")!);
    fireEvent.click(container.querySelector(".task-item-archived")!);
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith("dusty");
    fireEvent.click(getByTitle(title));
    expect(props.onPurgeArchived).toHaveBeenCalledExactlyOnceWith(null);
    expect(container.querySelector(".task-item-archived")).not.toBeNull();
  });
});

describe("ConfirmDialog", () => {
  const dialog = (props: Partial<React.ComponentProps<typeof ConfirmDialog>>) => (
    <ConfirmDialog title="T" body="B" onConfirm={() => {}} onClose={() => {}} {...props} />
  );

  it("confirms then closes, and cancels without confirming", () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const { getByText } = render(dialog({ confirmLabel: "Do it", onConfirm, onClose }));
    fireEvent.click(getByText("Do it"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(getByText("Cancel"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("leaves focus alone when the parent re-renders with a new onClose", () => {
    // App passes a fresh closure on every render (each stream frame, the
    // 3 s status tick); focus must not jump back to the destructive button.
    const view = (onClose: () => void) =>
      dialog({ confirmLabel: "Delete all", danger: true, onClose });
    const { getByText, rerender } = render(view(() => {}));
    expect(document.activeElement).toBe(getByText("Cancel"));
    getByText("Delete all").focus();
    const onClose = vi.fn();
    rerender(view(onClose));
    expect(document.activeElement).toBe(getByText("Delete all"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("Sidebar group quick-create", () => {
  it("offers a + on each folder group that creates in that folder without toggling it", () => {
    const props = sidebarFixture({
      workspaces: [sidebarWorkspace("w", { cwd: "/home/me/repo" })],
      activeWsId: "w",
    });
    const { getByTitle } = render(<Sidebar {...props} />);
    fireEvent.click(getByTitle("New workspace in /home/me/repo"));
    expect(props.onCreateIn).toHaveBeenCalledWith("/home/me/repo");
    expect(props.onToggleGroup).not.toHaveBeenCalled();
  });
});

describe("message status row", () => {
  const base = turn("m", { content: "done", timestamp: Date.UTC(2026, 0, 1, 10, 30), events: [] });
  const view = (fields: Partial<Message> = {}) => viewMessage({ ...base, ...fields });

  it("labels a context estimate and clears it on an explicit unknown boundary", () => {
    const { container, rerender } = render(
      view({ context: { tokens: 449, window: 272000, estimated: true } }),
    );
    const chip = container.querySelector(".ctx-chip")!;
    expect(chip.getAttribute("title")).toBe("Context estimate: 449 / 272,000 tokens");
    expect(chip.textContent).toBe("ctx 449 / 272k · 0%");
    expect(chip.textContent).not.toContain("~");
    rerender(view({ context: null }));
    expect(container.querySelector(".ctx-chip")?.textContent).toBe("ctx unknown");
    expect(container.querySelector(".ctx-bar")).toBeNull();
  });

  it("marks turns that ran in fast mode", () => {
    const { container } = render(view({ fast: true }));
    const chip = container.querySelector(".fast-chip")!;
    expect(chip.textContent).toContain("fast");
    expect(container.querySelector(".message-status")!.textContent).not.toContain("effort");
  });
});

it("shows a live branch and its PR, and removes stale git data when absent", async () => {
  const { GitBar } = await import("../src/workspace/GitBar");
  const view = render(
    <GitBar
      git={{ branch: "feat/x", dirty: 3, ahead: 1, behind: 0 }}
      pr={{
        number: 243,
        url: "https://x/pull/243",
        title: "Fix it",
        state: "open",
        draft: false,
        checks: "pending",
      }}
    />,
  );
  expect(view.getByText("feat/x")).toBeTruthy();
  expect(view.container.querySelector(".pr-card")?.textContent).toContain("Fix it");
  view.rerender(<GitBar git={null} pr={null} />);
  expect(view.container.textContent).toBe("");
});

describe("HistoryHint", () => {
  it("distinguishes initial loading, paging in flight, and empty history", async () => {
    const { HistoryHint } = await import("../src/chat/HistoryHint");
    const { container, rerender } = render(
      <HistoryHint hasMore={false} loading={false} loaded={false} count={0} />,
    );
    expect(container.textContent).toContain("Loading conversation");
    rerender(<HistoryHint hasMore loading loaded count={5} />);
    expect(container.textContent).toContain("Loading older messages");
    expect(container.querySelector(".spinner")).toBeTruthy();
    rerender(<HistoryHint hasMore={false} loading={false} loaded count={0} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("live thinking", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const live = (fields?: Partial<Message>) => streaming("m", fields);
  const viewLive = (fields: Partial<Message>) => viewMessage(live(fields));
  const viewAtStart = (liveThinking: string) =>
    viewLive({ liveThinking, liveThinkingSince: 10_000 });

  it("turns the same empty thinking box into an expandable trace when text arrives", () => {
    vi.setSystemTime(10_000);
    const { container, rerender, getByRole, queryByRole } = render(viewAtStart(""));
    expect(queryByRole("button", { name: "Expand steps" })).toBeNull();
    const box = container.querySelector(".step-group")!;
    const header = container.querySelector(".step-header")!;

    rerender(viewAtStart("Weighing the options."));
    expect(container.querySelector(".step-group")).toBe(box);
    expect(container.querySelector(".step-header")).toBe(header);
    const toggle = getByRole("button", { name: "Expand steps" });
    fireEvent.click(toggle);
    expect(container.querySelector(".trace-collapse")?.textContent).toBe("▴ Collapse steps");
    expect(container.querySelector(".live-thinking")!.textContent).toContain(
      "Weighing the options.",
    );

    rerender(viewAtStart("Weighing the options. Still thinking."));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".live-thinking")!.textContent).toContain("Still thinking.");
  });

  it.each([false, true])(
    "keeps the first-thinking box across the closing flush (open: %s)",
    (open) => {
      const { container, rerender } = render(viewLive({}));
      let msg = applyEventsToMessage(live(), [
        ev("thinking_delta", { startedAt: Date.now(), content: "Reasoned." }),
      ]);
      rerender(viewMessage(msg));
      const box = container.querySelector(".step-group")!;
      const toggle = box.querySelector("button")!;
      if (open) fireEvent.click(toggle);

      msg = applyEventsToMessage(msg, [
        ev("thinking_delta", { durationMs: 6_000, thinkingFollows: true }),
      ]);
      rerender(viewMessage(msg));
      expect(container.querySelector(".step-group")).toBe(box);
      expect(box.querySelector("button")).toBe(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
      expect(box.querySelector(".chip-live, .step-summary")).toBeNull();
      expect(box.querySelector(".live-thinking")?.textContent).toBe(open ? "Reasoned." : undefined);
      expect(container.querySelector(".turn-footer")).toBeNull();
      msg = applyEventsToMessage(msg, [
        ev("thinking", { content: "Reasoned.", durationMs: 6_000 }),
      ]);
      rerender(viewMessage(msg));
      expect(container.querySelector(".step-group")).toBe(box);
      expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
      expect(box.querySelector(".step-summary")!.textContent).toBe("1 thinking");
      expect(box.querySelector(".event-content")?.textContent).toBe(open ? "Reasoned." : undefined);
    },
  );

  it("drops the open draft when a duration-only close has no persisted thinking", () => {
    const initial = applyEventsToMessage(live(), [
      ev("thinking_delta", { startedAt: Date.now(), content: "Discarded draft." }),
    ]);
    const { container, rerender } = render(viewMessage(initial));
    fireEvent.click(container.querySelector(".step-header")!);
    expect(container.querySelector(".live-thinking")?.textContent).toBe("Discarded draft.");
    rerender(
      viewMessage(applyEventsToMessage(initial, [ev("thinking_delta", { durationMs: 1_000 })])),
    );
    expect(container.querySelector(".step-group")).toBeNull();
    expect(container.textContent).not.toContain("Discarded draft.");
  });

  it("keeps the folded box that follows text when its thinking ends", () => {
    const events = [readAtStart];
    const { container, rerender } = render(
      viewLive({ events, content: "Found it.", liveThinking: "Now", liveThinkingSince: 0 }),
    );
    const items = () => [...container.querySelectorAll(".message-content p, .step-group")];
    const before = items();
    expect(before.map((e) => e.tagName)).toEqual(["DIV", "P", "DIV"]);
    expect(before[1].textContent).toBe("Found it.");
    expect(before[2].textContent).toMatch(/^▸Thinking · \d+s$/);
    expect(container.querySelector(".turn-footer")).toBeNull();
    rerender(
      viewLive({
        events: [...events, ev("thinking", { content: "Now", contentOffset: 9 })],
        content: "Found it.",
      }),
    );
    expect(items()).toHaveLength(3);
    expect(items()[2]).toBe(before[2]);
    expect(items()[2].textContent).toBe("▸1 thinking");
  });

  it("matches a continuous stream and a timestamp-only reconnect snapshot during live thinking", () => {
    vi.setSystemTime(30_000);
    let streamed = live();
    streamed = applyEventsToMessage(streamed, [
      ev("tool_use", {
        toolName: "Read",
        toolUseId: "t1",
        content: "**Read** `a`",
        contentOffset: 0,
      }),
      ev("tool_result", { toolUseId: "t1", content: "ok" }),
      ev("thinking_delta", { startedAt: 26_000, content: "Weighing options." }),
    ]);
    const snapshot = live({ events: streamed.events, liveThinkingSince: 26_000 });
    const a = render(viewMessage(streamed));
    const b = render(viewMessage(snapshot));
    const header = (root: HTMLElement) => root.querySelector(".step-header")?.textContent;
    expect(header(a.container)).toContain("Thinking · 4s");
    expect(header(b.container)).toBe(header(a.container));
    expect(b.container.querySelector(".turn-footer")).toBeNull();
    b.rerender(
      viewMessage(
        applyEventsToMessage(snapshot, [
          ev("thinking_delta", { startedAt: 26_000, content: "Next check." }),
        ]),
      ),
    );
    a.unmount();
    fireEvent.click(b.getByRole("button", { name: "Expand steps" }));
    expect(b.getByText("Next check.")).toBeTruthy();
  });
});

describe("Sidebar disclosure accessibility", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps collapsed debug, resource and quota content inert until its own trigger opens it", async () => {
    stubHealth();
    const props = sidebarFixture({
      systemStatus: {
        osName: "macOS",
        osArch: "arm64",
        cpuModel: "Test CPU",
        cpuCores: 8,
        cpuUsage: 10,
        memUsed: 1,
        memTotal: 4,
        uptime: 1,
        hostname: "test",
      },
      quota: {
        refreshing: false,
        rows: [
          {
            provider: "openai-codex",
            name: "Codex",
            availability: "available",
            observedAt: SIDEBAR_NOW,
            windows: [{ label: "5h", usedPct: 40 }],
          },
        ],
      },
    });
    const { container, getByRole } = render(<Sidebar {...props} />);
    await act(async () => {});
    const debug = container.querySelector<HTMLElement>(".sidebar-debug-strip")!;
    const resources = container.querySelector<HTMLElement>(".system-resources")!;
    const details = container.querySelector<HTMLElement>(".quota-details")!;
    const expectOpen = (element: HTMLElement, open: boolean) => {
      expect(element.getAttribute("aria-hidden")).toBe(String(!open));
      expect(element.hasAttribute("inert")).toBe(!open);
      expect(element.classList.contains("open")).toBe(open);
    };
    expectOpen(debug, false);
    expectOpen(resources, false);
    expectOpen(details, false);

    fireEvent.click(getByRole("button", { name: "Debug tools" }));
    expectOpen(debug, true);
    expectOpen(resources, true);
    expectOpen(details, false);
    fireEvent.click(getByRole("button", { name: /^Codex/ }));
    expectOpen(details, true);

    fireEvent.click(getByRole("button", { name: "Debug tools" }));
    fireEvent.click(getByRole("button", { name: /^Codex/ }));
    expectOpen(debug, false);
    expectOpen(resources, false);
    expectOpen(details, false);
  });
});

describe("SystemStatusPanel", () => {
  it("shows CPU and memory without account or quota controls", () => {
    const status = {
      osName: "macOS",
      osArch: "arm64",
      cpuModel: "Test CPU",
      cpuCores: 8,
      cpuUsage: 10,
      memUsed: 1,
      memTotal: 4,
      uptime: 1,
      hostname: "test",
    } satisfies SystemStatus;
    const { container } = render(<SystemStatusPanel status={status} />);
    expect([...container.querySelectorAll(".status-label")].map((e) => e.textContent)).toEqual([
      "CPU",
      "Mem",
    ]);
    expect(container.querySelector("select")).toBeNull();
  });
});
