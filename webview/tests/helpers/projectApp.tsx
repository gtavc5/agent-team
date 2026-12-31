import { project, workspace } from "./fixtures";
import { advanceTime } from "./appTestKit";
import { act, render } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import { App } from "../../src/App";
import type { Project, Workspace } from "../../src/domain/client";
import { FakeSocket, initFrame, messagePage } from "../fakeSocket";

// App mirrors selection to the URL. Each test starts in a fresh browser tab.
afterEach(() => {
  const url = new URL(location.href);
  url.searchParams.delete("ws");
  history.replaceState(history.state, "", url);
});

export function receive(socket: FakeSocket, ...frames: unknown[]) {
  act(() => {
    for (const frame of frames) socket.receive(frame);
  });
}

export function bootProjectApp(
  workspaces: Workspace[],
  projects: Project[],
  active: string,
  fields: Record<string, unknown> = {},
) {
  window.history.replaceState(null, "", `?ws=${encodeURIComponent(active)}`);
  const view = render(<App />);
  const sock = FakeSocket.instances.at(-1)!;
  act(() => sock.open());
  receive(sock, initFrame(workspaces, { projects, ...fields }));
  const recv = (frame: unknown) => receive(sock, frame);
  const history = (...args: Parameters<typeof messagePage>) => recv(messagePage(...args));
  return { ...view, sock, recv, history };
}

export function stubAppSocket() {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
}

export function setupProjectApp() {
  vi.useFakeTimers();
  stubAppSocket();
}

export function resetProjectApp() {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
}

const repoSession = (id: string, now: number, fields: Partial<Workspace> = {}) =>
  workspace(id, {
    cwd: `/repo/${id}`,
    git: null,
    pr: null,
    createdAt: now - 5000,
    lastMessageAt: now - 5000,
    ...fields,
  });

export const cliceProject = (now: number, fields: Partial<Project> = {}) =>
  project("p1", { name: "clice", root: "/repo/clice", createdAt: now - 10_000, ...fields });

export function cliceSessions(now: number) {
  return {
    lead: repoSession("lead", now, {
      name: "clice · lead",
      cwd: "/repo/clice",
      projectLink: { projectId: "p1", role: "lead" },
      lastMessageAt: now - 4000,
    }),
    worker: repoSession("w1", now, {
      name: "modules",
      cwd: "/wt/clice-modules",
      projectLink: { projectId: "p1", role: "worker" },
      lastMessageAt: now - 3000,
    }),
  };
}

export const frame = () => advanceTime(20);
