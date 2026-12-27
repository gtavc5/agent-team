import { vi } from "vitest";
import type { Project, Workspace } from "../../src/domain/client";
import { FakeSocket, initFrame, messagePage } from "../fakeSocket";
import { project, workspace } from "./fixtures";
import { advanceTime, mountStateApp, receive } from "./stateTestKit";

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

export function bootProjectApp(
  workspaces: Workspace[],
  projects: Project[],
  active: string,
  fields: Record<string, unknown> = {},
) {
  window.history.replaceState(null, "", `?ws=${encodeURIComponent(active)}`);
  const { view, sock } = mountStateApp(initFrame(workspaces, { projects, ...fields }));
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

export const frame = () => advanceTime(20);
