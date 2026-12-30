import type { ModelOption } from "../../../src/config/presets";
import { onTestFinished, vi } from "vitest";
import { ProjectStore } from "../../../src/project/store";
import type { Objective } from "../../../src/project/objectives";
import { Server } from "../../../src/server/server";
import { closeHistory, saveIndex, saveWorkspace } from "../../../src/workspace/state";
import type { AgentState, Message } from "../../../src/workspace/types";
import type { Workspace } from "../../../src/workspace/workspace";
import { frameOfType, type Frame } from "./workspace-test-frames";
import { testDirectory } from "./temp-directory";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { once } from "node:events";
import WebSocket from "ws";
import { emptyUsage } from "../fakes";

function isolateHome(home: string) {
  for (const key of ["HOME", "USERPROFILE"]) {
    const previous = process.env[key];
    process.env[key] = home;
    onTestFinished(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

export function serverDirectories(prefix: string, register: (base: string) => void) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  register(base);
  const root = path.join(base, "repo");
  const web = path.join(base, "web");
  const home = path.join(base, "home");
  for (const dir of [root, web, home]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(web, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  isolateHome(home);
  return { base, root, web };
}

export function savedAgent(id: string, name: string, cwd: string): AgentState {
  const model = "gpt-6-astra";
  return {
    id,
    name,
    model,
    avatar: "A",
    color: "#fff",
    isDefault: true,
    session: {
      sessionId: null,
      config: { cwd, backend: "codex", model },
      usage: { ...emptyUsage },
    },
  };
}

export async function watchClient(
  socket: WebSocket,
  until?: (ready: () => boolean, what: string) => Promise<void>,
) {
  const frames: Frame[] = [];
  socket.on("message", (raw: Buffer) => frames.push(JSON.parse(raw.toString()) as Frame));
  await once(socket, "open");
  if (until) await until(() => frames.some(frameOfType("init")), "init");
  const send = (message: object) => socket.send(JSON.stringify(message));
  return { frames, send };
}

export async function connectClient(port: number, cookie?: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
  onTestFinished(() => socket.terminate());
  const { frames, send } = await watchClient(socket);
  const all = (type: string) => frames.filter(frameOfType(type));
  const consumed = new Map<string, number>();
  const next = async (type: string, timeout = 3000) => {
    const index = consumed.get(type) ?? 0;
    const frame = await vi.waitFor(
      () => {
        const match = all(type)[index];
        if (!match) throw new Error(`No ${type} frame at index ${index}`);
        return match;
      },
      { timeout },
    );
    consumed.set(type, index + 1);
    return frame;
  };
  const init = await next("init");
  return { socket, frames, send, all, next, init };
}

export async function startSeededServer(
  base: string,
  web = base,
  models: readonly ModelOption[] = [],
) {
  isolateHome(base);
  const server = new Server(0, base, web);
  try {
    const port = await server.listening;
    // Vitest forbids launching the Codex app-server. Seed offline options before init.
    if (models.length) server["catalog"].models.push(...models);
    const client = await connectClient(port);
    const stop = async () => {
      client.socket.terminate();
      await server.close();
    };
    return { server, port, stop, [Symbol.asyncDispose]: stop, ...client };
  } catch (error) {
    await server.close();
    throw error;
  }
}

// Panel tools belong to the session, not the UI socket. Keep that binding
// here so tests can observe dispatch through ordinary client frames.
export function seededLeadTool(server: Server, workspaceId: string) {
  const projects = server["projects"];
  const { tools } = projects.toolsFor(server["registry"].root(workspaceId)!);
  return (name: string, args: Record<string, unknown> = {}) => {
    // Keep a real worker queued until teardown, without launching a model turn.
    if (name === "start_session") projects.takeStartSlot();
    return tools.find((tool) => tool.name === name)!.handler(args);
  };
}

export const SEEDED_CODEX_MODELS: readonly ModelOption[] = [
  { id: "gpt-6-astra", backend: "codex", label: "GPT-6 Astra" },
];

export async function startSeededProject(
  name: string,
  opts?: {
    prefix?: string;
    configToml?: string;
    models?: readonly ModelOption[];
    beforeStart?: (ctx: {
      base: string;
      root: string;
      projectDir: string;
      projectId: string;
    }) => void;
    workers?: Array<{
      id: string;
      name: string;
      cwd?: string;
      archived?: boolean;
      messages?: Message[];
    }>;
  },
) {
  const base = testDirectory(opts?.prefix ?? "agent-team-seeded-project-");
  fs.writeFileSync(
    path.join(base, "config.toml"),
    `[pi]\nenabled = false\n${opts?.configToml ?? ""}`,
  );
  const root = path.join(base, "repo");
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt, { recursive: true });
  const store = new ProjectStore(base);
  const project = store.create(name, root);
  const leadId = "ws-lead";
  project.lead = { workspaceId: leadId, hostId: "local" };
  store.save(project);
  const projectDir = store.projectDir(project.id);
  const now = Date.now();
  const ids = [leadId];
  saveWorkspace(base, {
    id: leadId,
    name,
    project: "repo",
    hostId: "local",
    cwd: root,
    agents: [savedAgent("a-lead", "Lead", root)],
    createdAt: now,
    archivedAt: null,
    projectLink: { projectId: project.id, role: "lead" },
    messages: [],
  });
  for (const w of opts?.workers ?? []) {
    const cwd = w.cwd ?? wt;
    saveWorkspace(base, {
      id: w.id,
      name: w.name,
      project: "repo",
      hostId: "local",
      cwd,
      agents: [savedAgent(`a-${w.id}`, "Worker", cwd)],
      createdAt: now,
      archivedAt: w.archived ? 1 : null,
      projectLink: { projectId: project.id, role: "worker" },
      messages: w.messages ?? [],
    });
    ids.push(w.id);
  }
  saveIndex(base, ids);
  closeHistory(base);
  opts?.beforeStart?.({ base, root, projectDir, projectId: project.id });
  const running = await startSeededServer(base, base, opts?.models ?? SEEDED_CODEX_MODELS);
  onTestFinished(() => running.stop());
  const manager = running.server["projects"];
  const registry = running.server["registry"];
  const lead = registry.root(leadId)!;
  const leadTool = seededLeadTool(running.server, leadId);
  const call = (w: Workspace, tool: string, args: Record<string, unknown> = {}) => {
    if (tool === "start_session") manager.takeStartSlot();
    return manager
      .toolsFor(w)
      .tools.find((t) => t.name === tool)!
      .handler(args);
  };
  const workers = () => [...registry.roots()].filter((w) => w.projectLink?.role === "worker");
  const objectives = () =>
    manager.list()[0].objectives.filter((o): o is Objective => !("error" in o));
  return {
    ...running,
    base,
    root,
    project,
    projectDir,
    manager,
    registry,
    lead,
    leadTool,
    call,
    workers,
    objectives,
  };
}
