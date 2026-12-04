import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Sidebar } from "../src/sidebar/Sidebar";
import { FOLDED_IDLE_STORAGE_KEY } from "../src/sidebar/WorkerFoldRows";
import { StreamSilence } from "../src/sidebar/StreamSilence";
import type { Workspace } from "../src/state/useServer";
import { advanceTime } from "./helpers/appTestKit";
import { agent, project, workspace } from "./helpers/fixtures";
import { sidebarProps } from "./helpers/sidebar";

const NOW = 1_800_000_000_000;
const worker = (id: string, fields: Partial<Workspace> = {}) =>
  workspace(id, {
    createdAt: NOW - 1000,
    projectLink: { projectId: "p1", role: "worker" },
    ...fields,
  });
const queued = (id: string) => worker(id, { queued: true });
const blockers = [queued("Queue A"), queued("Queue B"), queued("Queue C")];
const workerSidebar = (workspaces: Workspace[]) =>
  sidebarProps({
    connected: false,
    workspaces,
    projects: [project("p1")],
    now: NOW,
  });

afterEach(() => {
  localStorage.removeItem(FOLDED_IDLE_STORAGE_KEY);
  vi.useRealTimers();
});

it("keeps Queued until the quiet threshold, then shows elapsed detail without periodic updates", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const busy = { busy: true, lastStreamAt: NOW - 119_999 };
  const view = render(
    <StreamSilence workspace={workspace("w", { queued: true, agents: [agent("a", busy)] })} />,
  );
  expect(screen.getByText("Queued")).toBeTruthy();
  advanceTime(1);
  const quiet = screen.getByLabelText("Quiet: No new events for 120s");
  expect(vi.getTimerCount()).toBe(0);
  advanceTime(30_000);
  fireEvent.focus(quiet);
  expect(screen.getByRole("tooltip").textContent).toBe("No new events for 150s");
  fireEvent.blur(quiet);
  expect(screen.queryByRole("tooltip")).toBeNull();
  view.rerender(
    <StreamSilence workspace={workspace("w", { agents: [agent("a", { busy: true })] })} />,
  );
  expect(screen.queryByText("Quiet")).toBeNull();
});

it("restores a manual fold and clears it when the group shrinks or the worker becomes active", () => {
  const idle = worker("Idle worker");
  const props = workerSidebar([idle, ...blockers]);
  const first = render(<Sidebar {...props} />);
  first.rerender(<Sidebar {...workerSidebar([{ ...idle, lastResult: "done" }, ...blockers])} />);
  fireEvent.click(screen.getByRole("button", { name: "Fold (1)" }));
  expect(JSON.parse(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)!)).toEqual(["Idle worker"]);
  first.unmount();

  const second = render(<Sidebar {...props} />);
  expect(screen.getByRole("button", { name: "Show 1 folded session" })).toBeTruthy();
  expect(screen.queryByText("Idle worker")).toBeNull();
  const remaining = [idle, ...blockers.slice(1)];
  const shrunk = [...remaining, { ...blockers[0], archivedAt: NOW }];
  second.rerender(<Sidebar {...props} workspaces={shrunk} snapshotReady={false} />);
  expect(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)).toBe('["Idle worker"]');
  second.rerender(<Sidebar {...props} workspaces={shrunk} snapshotReady />);
  expect(screen.getByText(idle.name)).toBeTruthy();
  expect(second.container.querySelector(".ws-idle-row")).toBeNull();
  expect(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)).toBeNull();
  second.rerender(<Sidebar {...props} workspaces={[...remaining, queued("Replacement")]} />);
  fireEvent.click(screen.getByRole("button", { name: "Fold (1)" }));
  second.rerender(<Sidebar {...props} activeWsId="Idle worker" />);
  expect(screen.getByText("Idle worker")).toBeTruthy();
  expect(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)).toBeNull();
});

it("does not prune a stored fold until an authoritative empty snapshot arrives", () => {
  localStorage.setItem(FOLDED_IDLE_STORAGE_KEY, JSON.stringify(["deleted"]));
  const props = workerSidebar([]);
  const view = render(<Sidebar {...props} snapshotReady={false} />);
  expect(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)).toBe('["deleted"]');
  view.rerender(<Sidebar {...props} snapshotReady />);
  expect(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)).toBeNull();
});

it("archives just the eligible worker's ID without selecting its row", () => {
  const onArchiveWorkspace = vi.fn();
  const onSelect = vi.fn();
  const props = workerSidebar([
    worker("idle"),
    worker("queued", { queued: true }),
    worker("starting", { agents: [agent("a", { busy: true, state: "idle" })] }),
  ]);
  render(<Sidebar {...props} onArchiveWorkspace={onArchiveWorkspace} onSelect={onSelect} />);
  const row = (name: string) => within(screen.getByText(name).closest<HTMLElement>(".task-item")!);
  fireEvent.click(row("idle").getByRole("button", { name: "Archive session" }));
  expect(onArchiveWorkspace).toHaveBeenCalledExactlyOnceWith("idle");
  expect(onSelect).not.toHaveBeenCalled();
  for (const name of ["queued", "starting"]) {
    expect(row(name).queryByRole("button", { name: "Archive session" })).toBeNull();
  }
});

it("merges fold IDs when two mounted sidebars persist separate workers", () => {
  const props = workerSidebar([worker("worker-a"), worker("worker-b"), ...blockers.slice(1)]);
  const a = render(<Sidebar {...props} activeWsId="worker-b" />);
  const b = render(<Sidebar {...props} activeWsId="worker-a" />);
  for (const view of [a, b]) {
    fireEvent.click(within(view.container).getByRole("button", { name: "Fold (1)" }));
  }
  expect(JSON.parse(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY)!)).toEqual([
    "worker-a",
    "worker-b",
  ]);
});
