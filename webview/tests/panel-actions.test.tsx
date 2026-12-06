// The panel's actions in a reply: a session started, a message sent (or
// failed), a report to the lead — each a line of its own, not a step.
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { MessageItem, SessionLinkContext } from "../src/chat/messages";
import { chipClassFor, chipLabelFor } from "../src/chat/toolPresentation";
import { formatScheduleTime } from "../src/composer/scheduleTime";
import type { Message, StreamEvent } from "../src/domain/client";

const call = (tool: string, content: string, over: Partial<StreamEvent> = {}): StreamEvent => ({
  kind: "tool_use",
  content,
  toolName: `mcp__panel__${tool}`,
  toolUseId: `t-${tool}-${content.length}`,
  ...over,
});

const events: StreamEvent[] = [
  call(
    "start_session",
    "**start_session** fix lexer in `wt/lexer`\n\n> Fix the lexer overflow.\n> Then run the tests.",
    { toolResult: 'Started session ws-17-abc ("fix lexer") in /repo/wt/lexer on claude-opus-5-5.' },
  ),
  call("read_session", "**read_session** `ws-17-abc`", { toolResult: "Session ws-17-abc …" }),
  call("manage_session", "**manage_session** `ws-17-abc`\n\n> please rebase", {
    toolResult: 'Sent to "fix lexer" (queued: it is busy).',
  }),
  call("manage_session", "**manage_session** `ws-9`\n\n> hi", {
    toolResult: "No session ws-9 in this project",
    toolResultIsError: true,
  }),
  call("finish_task", "**finish_task**\n\n> Lexer fixed, tests green."),
];

const msg: Message = {
  id: "m1",
  kind: "agent",
  agentId: "a1",
  content: "",
  timestamp: 0,
  status: "done",
  events,
};

describe("the panel's actions in a reply", () => {
  it("stand as lines of their own: what, to whom, what was sent, and whether it failed", () => {
    const open = vi.fn();
    const { container } = render(<MessageItem msg={msg} agents={[]} onOpenWorkspace={open} />);
    const actions = [...container.querySelectorAll<HTMLElement>(".banner-action")];
    expect(actions.map((a) => a.dataset.action)).toEqual([
      "start_session",
      "manage_session",
      "manage_session",
      "finish_task",
    ]);
    expect(actions[0].textContent).toContain("Fix the lexer overflow.");
    expect(actions[1].textContent).toContain("please rebase");
    expect(actions[3].textContent).toContain("Lexer fixed, tests green.");
    expect(actions[2].querySelector(".action-error")?.textContent).toBe(
      "No session ws-9 in this project",
    );
    expect(actions[3].className).toContain("banner-pending");
    // Reads stay among the steps.
    expect(container.querySelector(".step-group")!.textContent).toContain("read_session");

    // The session opens from its name.
    fireEvent.click(actions[0].querySelector("button.action-target")!);
    expect(open).toHaveBeenCalledExactlyOnceWith("ws-17-abc");

    // The whole task and what the panel answered, a click away.
    fireEvent.click(actions[0].querySelector(".banner-toggle")!);
    expect(actions[0].textContent).toContain("Then run the tests.");
    expect(actions[0].querySelector(".action-result")!.textContent).toContain(
      "Started session ws-17-abc",
    );
  });

  it("shows the archive action and links to its session", () => {
    const open = vi.fn();
    const archive = call("manage_session", "**manage_session** archive `ws-9`", {
      toolResult: 'Archived "worker".',
    });
    const { container } = render(
      <MessageItem msg={{ ...msg, events: [archive] }} agents={[]} onOpenWorkspace={open} />,
    );
    expect(container.querySelector(".banner-label")?.textContent).toBe("Archived");
    fireEvent.click(container.querySelector(".action-target")!);
    expect(open).toHaveBeenCalledWith("ws-9");
  });

  it("name sessions as they are called now, from a history page too", () => {
    // A summary page: no answer yet for the new session, the message's
    // answer cut; the names come from the sessions the panel knows.
    const summary: Message = {
      ...msg,
      detail: "summary",
      events: [
        call("start_session", "**start_session** fix lexer in `wt/lexer`\n\n> Fix it.", {
          resultLength: 80,
        }),
        call("manage_session", "**manage_session** `ws-17-abc`\n\n> please rebase", {
          toolResult: "Sent to",
          resultLength: 40,
        }),
        call("message_project", "**message_project** `proj-2`\n\n> can you look?", {
          resultLength: 60,
        }),
      ],
    };
    const load = vi.fn();
    const names = new Map([
      ["ws-17-abc", "lexer overflow"],
      ["proj-2", "kotatsu"],
    ]);
    const { container } = render(
      <SessionLinkContext.Provider value={{ nameOf: (id) => names.get(id) }}>
        <MessageItem msg={summary} agents={[]} onLoadDetails={load} />
      </SessionLinkContext.Provider>,
    );
    const actions = [...container.querySelectorAll<HTMLElement>(".banner-action")];
    expect(actions.map((a) => a.querySelector(".action-target")!.textContent)).toEqual([
      "fix lexer",
      "lexer overflow",
      "kotatsu",
    ]);
    expect(actions[1].querySelector(".banner-first-line")!.textContent).toBe("please rebase");
    // Opening one fetches what the page left out.
    fireEvent.click(actions[1].querySelector(".banner-toggle")!);
    expect(load).toHaveBeenCalledWith("m1");
  });

  it("elevates only schedule_message create into .banner-schedule and keeps other actions as steps", () => {
    const runAt = Date.parse("2030-01-01T15:10:00.000Z");
    const expectedTime = formatScheduleTime(runAt);
    const createOk = call(
      "schedule_message",
      "**schedule_message** Schedule message\n\n> Check the CI run",
      {
        toolUseId: "sched-ok",
        toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
        toolResult: JSON.stringify({ id: "uuid-1", status: "scheduled", trigger: { runAt } }),
      },
    );
    const createLong = call(
      "schedule_message",
      "**schedule_message** Schedule message\n\n> First line of reminder\n> Second line of reminder",
      {
        toolUseId: "sched-long",
        toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
        toolResult: JSON.stringify({ id: "uuid-2", status: "scheduled" }),
      },
    );
    const createPending = call(
      "schedule_message",
      "**schedule_message** Schedule message\n\n> Still creating",
      {
        toolUseId: "sched-pending",
        toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
      },
    );
    const createFailed = call(
      "schedule_message",
      "**schedule_message** Schedule message\n\n> Past reminder",
      {
        toolUseId: "sched-fail",
        toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
        toolResult: "Schedule time must be in the future",
        toolResultIsError: true,
      },
    );
    const listStep = call("schedule_message", "**schedule_message** List scheduled messages", {
      toolUseId: "sched-list",
      toolInput: { tool: "schedule_message", scheduleAction: "list" },
      toolResult: "[]",
    });
    const cancelStep = call("schedule_message", "**schedule_message** Cancel scheduled message", {
      toolUseId: "sched-cancel",
      toolInput: { tool: "schedule_message", scheduleAction: "cancel" },
      toolResult: '{"status":"cancelled"}',
    });

    const liveEvents = [createOk, listStep, cancelStep, createLong, createPending, createFailed];
    const { container } = render(<MessageItem msg={{ ...msg, events: liveEvents }} agents={[]} />);

    expect(container.querySelectorAll(".banner-action")).toHaveLength(0);
    const banners = [...container.querySelectorAll<HTMLElement>(".banner-schedule")];
    expect(banners).toHaveLength(4);

    // Short succeeded create shows browser-local time and quoted body without raw JSON or plumbing.
    expect(banners[0].querySelector(".banner-label")?.textContent).toBe("Scheduled");
    expect(banners[0].querySelector("time")?.textContent).toBe(expectedTime);
    expect(banners[0].querySelector("blockquote")?.textContent?.trim()).toBe("Check the CI run");
    expect(banners[0].textContent).not.toContain("uuid-1");
    expect(banners[0].textContent).not.toContain(String(runAt));
    expect(banners[0].textContent).not.toContain("schedule_message");
    expect(banners[0].querySelector(".banner-toggle")).toBeNull();

    // Multiline create starts folded and unfolds on click.
    expect(banners[1].className).toContain("banner-folded");
    expect(banners[1].querySelector(".banner-first-line")?.textContent).toBe(
      "First line of reminder",
    );
    fireEvent.click(banners[1].querySelector(".banner-toggle")!);
    expect(banners[1].className).not.toContain("banner-folded");
    expect(banners[1].querySelector("blockquote")?.textContent).toContain(
      "Second line of reminder",
    );
    expect(banners[1].textContent).not.toContain("uuid-2");

    // Pending and failed states render cleanly.
    expect(banners[2].className).toContain("banner-pending");
    expect(banners[3].className).toContain("banner-failed");
    expect(banners[3].querySelector(".banner-icon")?.textContent).toBe("!");
    expect(banners[3].querySelector(".action-error")?.textContent).toBe(
      "Schedule time must be in the future",
    );

    // Non-create actions remain compact steps with the purple .chip-schedule chip.
    const stepBox = container.querySelector<HTMLElement>(".step-group")!;
    const miniChip = stepBox.querySelector<HTMLElement>(".chip-schedule")!;
    expect(miniChip.textContent).toBe("⏰ Schedule");
    fireEvent.click(stepBox.querySelector(".step-header")!);
    expect(stepBox.textContent).toContain("List scheduled messages");
    expect(stepBox.textContent).toContain("Cancel scheduled message");
    expect(stepBox.textContent).not.toContain("schedule_message");

    // Summary/reconnect snapshot renders identically and fetches details when truncated.
    const load = vi.fn();
    const summaryMsg: Message = {
      ...msg,
      detail: "summary",
      events: [
        {
          kind: "tool_use",
          toolName: "mcp__panel__schedule_message",
          toolUseId: "sched-ok",
          toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
          content: "**schedule_message** Schedule message\n\n> Check the CI run",
          bodyLength: 56,
          resultLength: 60,
        },
        {
          kind: "tool_use",
          toolName: "mcp__panel__schedule_message",
          toolUseId: "sched-trunc",
          toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
          content: "**schedule_message** Schedule message\n\n> Long body…",
          bodyLength: 900,
          resultLength: 60,
        },
      ],
    };
    const { container: snap } = render(
      <MessageItem msg={summaryMsg} agents={[]} onLoadDetails={load} />,
    );
    const snapBanners = [...snap.querySelectorAll<HTMLElement>(".banner-schedule")];
    expect(snapBanners).toHaveLength(2);
    expect(snapBanners[0].className).toBe(banners[0].className);
    expect(snapBanners[0].querySelector("time")?.textContent).toBe(expectedTime);
    expect(snapBanners[0].querySelector("blockquote")?.textContent?.trim()).toBe(
      "Check the CI run",
    );
    fireEvent.click(snapBanners[1].querySelector(".banner-toggle")!);
    expect(load).toHaveBeenCalledWith("m1");
  });

  it("keeps historical ScheduleWakeup, CronCreate, CronDelete, and schedule notices intact", () => {
    expect(chipClassFor("ScheduleWakeup", "tool_use")).toBe("chip-schedule");
    expect(chipClassFor("CronCreate", "tool_use")).toBe("chip-schedule");
    expect(chipClassFor("CronDelete", "tool_use")).toBe("chip-schedule");
    expect(chipLabelFor("ScheduleWakeup")).toBe("⏰ Wake-up");

    const { container } = render(
      <MessageItem
        msg={{
          ...msg,
          events: [
            {
              kind: "tool_use",
              toolName: "ScheduleWakeup",
              toolUseId: "t-wake",
              content: "**ScheduleWakeup** in 8m — watching CI\n\n> check the CI run",
            },
            {
              kind: "notice",
              level: "schedule",
              content: "in 8m — watching CI\n\n> check the CI run",
            },
          ],
        }}
        agents={[]}
      />,
    );
    expect(container.querySelector(".step-group .chip-schedule")?.textContent).toBe("⏰ Wake-up");
    expect(container.querySelector(".banner-schedule .banner-label")?.textContent).toBe(
      "Scheduled",
    );
  });
});
