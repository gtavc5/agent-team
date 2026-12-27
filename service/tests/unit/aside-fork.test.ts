import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AsideHub } from "../../src/server/aside-hub";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import type { HostSessionHandle } from "../../src/session/handle";
import type { resolvePiForkLeaf } from "../../src/session/pi-storage";
import type { Message } from "../../src/workspace/types";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { FakeHost, FakeSession } from "./fakes";
import { testDirectory } from "./helpers/temp-directory";
import { workspaceCallbacks, workspaceRegistry } from "./helpers/workspace-fixture";

const TS0 = "2026-01-01T00:00:00.000Z";
const WS_PARENT = "ws-parent";
const ANCHOR = "m-anchor";
const tempDir = testDirectory;
function testMsg(id: string, content: string, ts: number, extra: Partial<Message> = {}): Message {
  return { id, kind: "agent", agentId: null, content, timestamp: ts, status: "done", ...extra };
}
function piMsgEntry(id: string, parentId: string | null, role: string, text: string) {
  const message = { role, content: [{ type: "text", text }] };
  return {
    type: "message",
    id,
    parentId,
    timestamp: TS0,
    message,
  } as unknown as Parameters<typeof resolvePiForkLeaf>[0][number];
}
function writePiSessionFile(dir: string, id: string, cwd: string, entries: object[]): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const header = { type: "session", version: 3, id, timestamp: TS0, cwd };
  fs.writeFileSync(file, [header, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
}
function readPiFile(file: string): Array<Record<string, unknown>> {
  const text = fs.readFileSync(file, "utf8").trim();
  return text ? text.split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : [];
}
type AdvisorSpec = NonNullable<Parameters<AsideHub["sendAside"]>[0]["advisors"]>[number];
function advisorSpec(model: string, extra: Partial<AdvisorSpec> = {}): AdvisorSpec {
  return { name: "Claimed", model, avatar: "c", color: "#000", ...extra };
}
const freshOther = () => advisorSpec("mock/other", { carryForward: false });
type SendAsideOpts = Partial<Parameters<AsideHub["sendAside"]>[0]>;
function sendAside(hub: AsideHub, content: string, opts: SendAsideOpts = {}) {
  return hub.sendAside({ parentWorkspaceId: WS_PARENT, anchorMessageId: ANCHOR, content, ...opts });
}
const MODELS = ["mock/test", "mock/other"].map((id) => ({ id, label: id, backend: "pi" as const }));
const QUIET = { announce: false };
/** Parent whose lead Pi agent is parked at a real JSONL leaf (its anchor reply). */
function makeForkFamily() {
  const instance = tempDir("yaat-aside-fork-instance-");
  const host = new FakeHost();
  host.createSession = (_id, config) => {
    const session = new FakeSession(config);
    host.lastSession = session;
    (session as unknown as HostSessionHandle).send = (input, hooks) => {
      const inputId = typeof input === "string" ? "i" : input.inputId;
      session.isRunning = true;
      const attempt = { inputId, generation: 1, startedAt: Date.now() };
      hooks?.onBeforeWrite?.({ ...attempt, beforeLeafId: null, beforeEntryCount: 0 });
      session.emit("user_message_accepted", { inputId });
      return Promise.resolve({ disposition: "started" as const });
    };
    return session;
  };
  const hosts = workspaceRegistry(host);
  const registry = new WorkspaceRegistry();
  const broadcastUI = vi.fn();
  const residencyStub = { load: () => true, schedule: vi.fn(), flush: vi.fn(), saveIndex: vi.fn() };
  const callbacks: WorkspaceCallbacks = { ...workspaceCallbacks };
  const parentCwd = tempDir("yaat-aside-fork-cwd-");
  const parent = new Workspace(WS_PARENT, "Main", "proj", host.id, parentCwd, hosts, callbacks);
  registry.add(parent);
  const lowCfg = { backend: "pi", effort: "low" } as never;
  const parentAgent = parent.addAgent("Main", "mock/test", "a", "#111", lowCfg, QUIET);
  const sessionId = "parent-session";
  const seedDir = tempDir("yaat-aside-fork-parent-");
  const seed = [piMsgEntry("u1", null, "user", "q"), piMsgEntry("a1", "u1", "assistant", "anchor")];
  const sessionFile = writePiSessionFile(seedDir, sessionId, parent.cwd, seed);
  const parentSession = host.lastSession!;
  Object.assign(parentSession, { sessionId, sessionFile });
  parent.messages.push(
    testMsg(ANCHOR, "anchor", 1, { agentId: parentAgent.id, model: "mock/test" }),
  );
  const hub = new AsideHub({
    baseDir: instance,
    uploadsDir: tempDir("yaat-aside-fork-uploads-"),
    registry,
    config: () => ({ presets: [] }),
    piConfig: () => ({}),
    models: () => MODELS,
    hostRegistry: hosts,
    residency: residencyStub as never,
    wsHub: { broadcastUI } as never,
    isProjectSealed: () => false,
    makeCallbacks: (id: string) => ({
      ...callbacks,
      onSaveNow: () => void residencyStub.flush(id),
      onPersist: () => void residencyStub.schedule(id),
    }),
    listInfo: (w: Workspace) => w.getInfo(false),
    unarchiveWorkspace: () => true,
  } as never);
  const forkSpec = (extra: Partial<AdvisorSpec> = {}) =>
    advisorSpec("mock/test", { contextMode: "fork", ...extra });
  return { parent, parentAgent, hub, sessionFile, parentSession, forkSpec };
}
describe("aside fork creation (happy paths)", () => {
  it("seats the anchored Gemini author once across pools, even with three guest seats taken", async () => {
    const f = makeForkFamily();
    const ultra = "google-ai-ultra/gemini-4-neon";
    const acp = "antigravity-acp/gemini-4-neon";
    f.parentAgent.model = ultra;
    const fork = f.forkSpec({ model: acp });
    await expect(
      sendAside(f.hub, "duplicate", { advisors: [advisorSpec(ultra), fork] }),
    ).rejects.toThrow(/already has/);
    const { aside } = await sendAside(f.hub, "review", {
      advisors: [advisorSpec("mock/a"), advisorSpec("mock/b"), advisorSpec("mock/c"), fork],
    });
    const { agent } = await f.hub.inviteAdvisor(aside.id, advisorSpec(ultra));
    expect(agent).toMatchObject({ name: f.parentAgent.name, model: acp });
    expect(aside.aside!.advisors[agent.id].forkedFrom?.agentId).toBe(f.parentAgent.id);
    expect(aside.agents.size).toBe(4);
  });

  it("forks a completed reply into a cold read-only advisor while Pi streams a later turn", async () => {
    const f = makeForkFamily();
    f.parentSession.isRunning = true;
    f.parent.messages.push(
      testMsg("m-later", "Still writing", 2, { agentId: f.parentAgent.id, status: "streaming" }),
    );
    const laterInput = JSON.stringify(piMsgEntry("u2", "a1", "user", "later question"));
    fs.appendFileSync(f.sessionFile, laterInput + '\n{"type":"message","id":"a2"');
    const parentLog = fs.readFileSync(f.sessionFile, "utf8");

    const { aside } = await sendAside(f.hub, "check original reply", { advisors: [f.forkSpec()] });
    const [advisor] = aside.agents.values();
    const state = advisor.session.getState();
    expect(state.config.readOnly).toBe(true);
    const records = readPiFile(state.sessionFile!);
    expect(records[0].yaatInheritedEndId).toBe("a1");
    expect(records[0].yaatForkSourceId).toBeUndefined();
    expect(records.slice(1).map((r) => r.id)).toEqual(["u1", "a1"]);
    expect(fs.readFileSync(f.sessionFile, "utf8")).toBe(parentLog);

    fs.appendFileSync(f.sessionFile, "\n" + laterInput + "\n");
    await expect(
      sendAside(f.hub, "reject malformed complete line", {
        advisors: [f.forkSpec()],
      }),
    ).rejects.toThrow(/missing or unreadable/);
  });

  it("invites a fork while Pi has background work and a queued prompt", async () => {
    const f = makeForkFamily();
    const { aside } = await sendAside(f.hub, "ask a peer first", { advisors: [freshOther()] });
    f.parent.agents.get(f.parentAgent.id)!.live.runState = "waiting";
    f.parent.messages.push(
      testMsg("m-queued", "Follow up", 2, {
        kind: "user",
        queuedFor: f.parentAgent.id,
        status: "queued",
      }),
    );
    const { agent } = await f.hub.inviteAdvisor(aside.id, f.forkSpec());
    expect(aside.aside!.advisors[agent.id].forkedFrom?.messageId).toBe(ANCHOR);
    const file = aside.agents.get(agent.id)!.session.getState().sessionFile!;
    expect(readPiFile(file)[0].yaatForkSourceId).toBeUndefined();
  });
});
