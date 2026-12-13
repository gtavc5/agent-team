import { act, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import { SidebarPane } from "../src/shell/SidebarPane";
import { Sidebar } from "../src/sidebar/Sidebar";
import { ServerClient } from "../src/state/serverClient";
import { ServerProvider } from "../src/state/serverContext";
import { FakeSocket, initFrame } from "./fakeSocket";
import { agent, workspace } from "./helpers/fixtures";
import { sidebarProps } from "./helpers/sidebar";

const NOW = 1_800_000_000_000;
it("renders the aside indicator on busy-aside rows and collapsed groups while hiding archive", () => {
  const busyParent = workspace("busy-parent", {
    name: "Busy aside parent",
    cwd: "/repo/one",
    createdAt: NOW - 1_000,
  });
  const idlePeer = workspace("idle-peer", {
    name: "Idle peer",
    cwd: "/repo/one",
    createdAt: NOW - 2_000,
  });
  const collapsedParent = workspace("collapsed-parent", {
    name: "Collapsed aside parent",
    cwd: "/repo/two",
    createdAt: NOW - 3_000,
  });
  const asideBusyIds = new Set([busyParent.id, collapsedParent.id]);
  const { container } = render(
    createElement(
      Sidebar,
      sidebarProps({
        workspaces: [busyParent, idlePeer, collapsedParent],
        asideBusyIds,
        groupOverrides: { "/repo/two": false },
        now: NOW,
        onArchiveWorkspace: vi.fn(),
      }),
    ),
  );

  const busyRow = screen.getByText("Busy aside parent").closest<HTMLElement>(".task-item")!;
  expect(busyRow.querySelector(".task-status.aside")).not.toBeNull();
  expect(busyRow.classList.contains("task-item-active")).toBe(false);
  expect(within(busyRow).queryByRole("button", { name: "Archive session" })).toBeNull();

  const idleRow = screen.getByText("Idle peer").closest<HTMLElement>(".task-item")!;
  expect(idleRow.querySelector(".task-status.idle")).not.toBeNull();
  expect(within(idleRow).getByRole("button", { name: "Archive session" })).toBeTruthy();

  const collapsedHeader = Array.from(
    container.querySelectorAll<HTMLElement>(".ws-group-header"),
  ).find((el) => el.textContent?.includes("two"))!;
  expect(collapsedHeader.querySelector(".task-status.aside")).not.toBeNull();
});

it("hides Archive when a sleeping parent has a busy aside or when a child aside is queued-only", () => {
  const sleepingParent = workspace("sleep-parent", {
    name: "Sleeping parent",
    cwd: "/repo/one",
    agents: [agent("a", { state: "sleeping" })],
  });
  render(
    createElement(
      Sidebar,
      sidebarProps({
        workspaces: [sleepingParent],
        asideBusyIds: new Set([sleepingParent.id]),
        now: NOW,
        onArchiveWorkspace: vi.fn(),
      }),
    ),
  );
  const sleepingRow = screen.getByText("Sleeping parent").closest<HTMLElement>(".task-item")!;
  expect(sleepingRow.querySelector(".task-status.sleeping")).not.toBeNull();
  expect(within(sleepingRow).queryByRole("button", { name: "Archive session" })).toBeNull();

  // Queued-only (non-busy) child aside through SidebarPane must still flag the parent and hide Archive.
  const queuedParent = workspace("queued-parent", {
    name: "Queued aside parent",
    cwd: "/repo/queued",
  });
  const queuedAside = workspace("aside-queued", {
    name: "Queued aside",
    cwd: "/repo/queued",
    queued: true,
    aside: {
      parentWorkspaceId: queuedParent.id,
      anchorMessageId: "m1",
      anchor: { messageId: "m1", author: "You", content: "hi" },
      advisors: {},
      turnCount: 0,
      latestPreview: "",
      advisoryReadOnly: false,
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
  });
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  const client = new ServerClient();
  client.start();
  const socket = FakeSocket.instances.at(-1)!;
  act(() => {
    socket.open();
    socket.receive(initFrame([queuedParent], { asides: [queuedAside] }));
  });
  const noop = () => {};
  const { unmount } = render(
    createElement(ServerProvider, {
      client,
      children: createElement(SidebarPane, {
        activeWsId: null,
        sidebarOpen: true,
        onSelect: noop,
        onDelete: noop,
        onDeleteProject: noop,
        onJump: noop,
        onCreate: noop,
        onCreateProject: noop,
        onReplayDemo: noop,
        onPurgeArchived: noop,
        onDebugSnapshot: () => Promise.resolve(""),
      }),
    }),
  );
  const queuedRow = screen.getByText("Queued aside parent").closest<HTMLElement>(".task-item")!;
  expect(queuedRow.querySelector(".task-status.aside")).not.toBeNull();
  expect(within(queuedRow).queryByRole("button", { name: "Archive session" })).toBeNull();
  unmount();
  client.stop();
  vi.unstubAllGlobals();
});
