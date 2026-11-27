import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { MessageItem } from "../src/chat/messages";
import * as format from "../src/format";
import type { Message, MessageOrigin, Workspace } from "../src/state/useServer";
import { agent, message, workspace } from "./helpers/fixtures";
import { bootProjectApp, frame, resetProjectApp, setupProjectApp } from "./helpers/projectApp";

const NOW = 1_800_000_000_000;
const laffey = agent("laffey", {
  name: "Laffey",
  avatar: "L",
  color: "#765009",
  model: "gpt-6.2-sol",
});

function report(
  from: MessageOrigin,
  content = "Finished:\n\nAll checks passed.",
  id = "report",
): Message {
  return message(id, {
    kind: "user",
    agentId: null,
    content,
    timestamp: NOW,
    status: "done",
    from,
  });
}

afterEach(() => {
  cleanup();
  resetProjectApp();
});

describe("worker report content identity", () => {
  it.each(["Finished", "Progress"] as const)(
    "replaces only the leading %s: prefix and preserves gutter, header and copy",
    (status) => {
      const onOpenWorkspace = vi.fn();
      const writeText = vi.fn(() => Promise.resolve());
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      const content = `${status}:\n\nAll checks passed.`;
      const from = { workspaceId: "w1", name: "modules", role: "worker" } as const;
      const { container, getByRole, getByText } = render(
        <MessageItem
          msg={report(from, content)}
          agents={[]}
          workerAgent={laffey}
          onOpenWorkspace={onOpenWorkspace}
        />,
      );

      expect(container.querySelector(".message-gutter .avatar-from")?.textContent).toBe("◇");
      expect(container.querySelector(".message-gutter .agent-avatar")).toBeNull();
      const session = getByText("modules");
      expect(session.className).toContain("from-author");
      fireEvent.click(session);
      expect(onOpenWorkspace).toHaveBeenCalledExactlyOnceWith("w1");

      const prefix = container.querySelector(".worker-report-prefix")!;
      const avatar = prefix.querySelector(".agent-avatar")!;
      expect(avatar.textContent).toBe("L");
      expect(avatar.getAttribute("title")).toBe("Laffey (gpt-6.2-sol)");
      expect(avatar.getAttribute("style")).toContain("width: 16px");
      expect(prefix.querySelector(".worker-report-agent")?.textContent).toBe("Laffey");
      expect(prefix.querySelector(".worker-report-agent")?.getAttribute("style")).toContain(
        "color-mix",
      );
      expect(prefix.textContent).toContain(`${status}:`);
      expect(container.querySelector(".message-content")?.textContent).toContain(
        "All checks passed.",
      );

      fireEvent.click(getByRole("button", { name: "Copy message" }));
      expect(writeText).toHaveBeenCalledExactlyOnceWith(content);
    },
  );

  it("recognizes a status prefix at end of string", () => {
    const { container } = render(
      <MessageItem
        msg={report({ workspaceId: "w1", name: "modules", role: "worker" }, "Finished:")}
        agents={[]}
        workerAgent={laffey}
      />,
    );
    expect(container.querySelector(".worker-report-prefix")?.textContent).toContain("Finished:");
    expect(container.querySelector(".worker-report-agent")?.textContent).toBe("Laffey");
  });

  it.each([
    ["Finished:\nAll checks passed.", "P"],
    ["Progress:\n---", "H2"],
  ])("preserves the original Markdown block for %s", (content, tagName) => {
    const from = { workspaceId: "w1", name: "modules", role: "worker" } as const;
    const plain = render(<MessageItem msg={report(from, content)} agents={[]} />);
    const enhanced = render(
      <MessageItem msg={report(from, content)} agents={[]} workerAgent={laffey} />,
    );

    const prefix = enhanced.container.querySelector(".worker-report-prefix")!;
    expect(prefix.parentElement?.tagName).toBe(tagName);
    expect(
      [...enhanced.container.querySelector(".message-content")!.children].map((el) => el.tagName),
    ).toEqual(
      [...plain.container.querySelector(".message-content")!.children].map((el) => el.tagName),
    );
    expect(enhanced.container.querySelector(".message-content hr")).toBeNull();
  });

  it("accepts CRLF line endings and copies their exact original string", () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const content = "Progress:\r\n\r\nStill running.";
    const { container, getByRole } = render(
      <MessageItem
        msg={report({ workspaceId: "w1", name: "modules", role: "worker" }, content)}
        agents={[]}
        workerAgent={laffey}
      />,
    );

    expect(container.querySelector(".worker-report-prefix")?.textContent).toContain("Progress:");
    expect(container.querySelector(".message-content")?.textContent).toContain("Still running.");
    fireEvent.click(getByRole("button", { name: "Copy message" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(content);
  });

  it("renders non-matching content through the unchanged fallback even with a worker agent", () => {
    const from = { workspaceId: "w1", name: "modules", role: "worker" } as const;
    const content = "Finished work:\n\nAll checks passed.";
    const plain = render(<MessageItem msg={report(from, content)} agents={[]} />);
    const enhanced = render(
      <MessageItem msg={report(from, content)} agents={[]} workerAgent={laffey} />,
    );

    expect(enhanced.container.querySelector(".worker-report-prefix")).toBeNull();
    expect(enhanced.container.querySelector(".message-content")?.innerHTML).toBe(
      plain.container.querySelector(".message-content")?.innerHTML,
    );
  });

  it("uses the unchanged fallback when the source agent is missing", () => {
    const { container } = render(
      <MessageItem
        msg={report({ workspaceId: "gone", name: "Deleted worker", role: "worker" })}
        agents={[]}
      />,
    );

    expect(container.querySelector(".worker-report-prefix")).toBeNull();
    expect(container.querySelector(".message-content p")?.textContent).toBe("Finished:");
    expect(container.querySelector(".message-gutter .avatar-from")?.textContent).toBe("◇");
    expect(container.querySelector(".from-author")?.textContent).toBe("Deleted worker");
  });

  it.each([
    [{ workspaceId: "lead", name: "lead", role: "lead" }, "◆", "Lead"],
    [{ workspaceId: "peer", name: "clice", role: "peer" }, "◆", "clice · lead"],
    [{ workspaceId: "w1", name: "modules", role: "panel" }, "▣", "Panel · modules"],
  ] as const)("keeps non-worker $role rendering unchanged", (from, glyph, label) => {
    const { container, getByText, queryByText } = render(
      <MessageItem msg={report(from)} agents={[]} workerAgent={laffey} />,
    );

    expect(container.querySelector(".worker-report-prefix")).toBeNull();
    expect(container.querySelector(".message-gutter .avatar-from")?.textContent).toBe(glyph);
    expect(container.querySelector(".message-gutter .agent-avatar")).toBeNull();
    expect(container.querySelector(".message-header .from-author")?.textContent).toBe(label);
    expect(getByText(label).className).toContain("from-author");
    expect(queryByText("Laffey")).toBeNull();
  });
});

describe("worker agent resolution from client workspaces", () => {
  beforeEach(setupProjectApp);

  const lead = () => workspace("lead", { name: "clice · lead", createdAt: NOW - 5_000 });
  const source = (id: string, agents: Workspace["agents"]) =>
    workspace(id, { name: id === "w1" ? "modules" : id, agents, createdAt: NOW - 4_000 });
  const showReports = (workspaces: Workspace[], messages: Message[]) => {
    const view = bootProjectApp(workspaces, [], "lead");
    view.recv({ type: "workspace_messages", workspaceId: "lead", messages });
    frame();
    return view;
  };

  it("uses the source workspace default agent rather than the first non-default agent", () => {
    const shorekeeper = agent("shorekeeper", {
      name: "Shorekeeper",
      avatar: "S",
      isDefault: false,
    });
    showReports(
      [lead(), source("w1", [shorekeeper, laffey])],
      [report({ workspaceId: "w1", name: "modules", role: "worker" })],
    );

    expect(document.querySelector(".worker-report-agent")?.textContent).toBe("Laffey");
    expect(document.querySelector(".worker-report-prefix .agent-avatar")?.textContent).toBe("L");
    expect(document.querySelector(".message-gutter .avatar-from")?.textContent).toBe("◇");
    expect(document.querySelector(".message-header .from-author")?.textContent).toBe("modules");
  });

  it("uses the first source agent when none is marked default", () => {
    const perseus = agent("perseus", { name: "Perseus", avatar: "P", isDefault: false });
    showReports(
      [lead(), source("w1", [perseus])],
      [report({ workspaceId: "w1", name: "modules", role: "worker" })],
    );

    expect(document.querySelector(".worker-report-agent")?.textContent).toBe("Perseus");
    expect(document.querySelector(".worker-report-prefix .agent-avatar")?.textContent).toBe("P");
  });

  it("keeps the memoized report still through runtime and unrelated workspace updates", () => {
    const other = agent("other", { name: "Other", avatar: "O", isDefault: true });
    const view = showReports(
      [lead(), source("w1", [laffey]), source("other", [other])],
      [
        report({ workspaceId: "w1", name: "modules", role: "worker" }),
        report(
          { workspaceId: "w1", name: "modules", role: "worker" },
          "Finished work:\n\nAll checks passed.",
          "nonmatching",
        ),
      ],
    );
    const timestamps = vi.spyOn(format, "formatMessageTime");
    timestamps.mockClear();

    view.recv({
      type: "agent_updated",
      workspaceId: "w1",
      agent: { ...laffey, activity: "Working", lastStreamAt: NOW + 1 },
    });
    frame();
    expect(timestamps).not.toHaveBeenCalled();
    view.recv({
      type: "agent_updated",
      workspaceId: "other",
      agent: { ...other, avatar: "N" },
    });
    frame();

    expect(timestamps).not.toHaveBeenCalled();
    view.recv({
      type: "agent_updated",
      workspaceId: "w1",
      agent: { ...laffey, avatar: "X" },
    });
    frame();
    // Only the matching row reparses its new avatar; the nonmatching row's
    // props and rendered Markdown stay completely unchanged.
    expect(timestamps).toHaveBeenCalledTimes(1);
  });

  it("falls back separately for a deleted source and a source with no agents", () => {
    showReports(
      [lead(), source("w1", [])],
      [
        report(
          { workspaceId: "w1", name: "Empty worker", role: "worker" },
          "Finished:\n\nEmpty source.",
          "empty-source",
        ),
        report(
          { workspaceId: "gone", name: "Deleted worker", role: "worker" },
          "Progress:\n\nDeleted source.",
          "deleted-source",
        ),
      ],
    );

    for (const [id, status, name] of [
      ["empty-source", "Finished:", "Empty worker"],
      ["deleted-source", "Progress:", "Deleted worker"],
    ] as const) {
      const row = document.querySelector(`#msg-${id}`)!;
      expect(row.querySelector(".worker-report-prefix")).toBeNull();
      expect(row.querySelector(".message-content p")?.textContent).toBe(status);
      expect(row.querySelector(".message-gutter .avatar-from")?.textContent).toBe("◇");
      expect(row.querySelector(".message-header .from-author")?.textContent).toBe(name);
    }
  });
});
