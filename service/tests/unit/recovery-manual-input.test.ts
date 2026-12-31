import { afterEach, expect, it, vi } from "vitest";
import { saveIndex, saveWorkspace } from "../../src/workspace/state";
import { failNetwork, setupProjects, useRecoveryClock } from "./projectHarness";

async function waitingLead(backend: "pi" | "codex" = "codex") {
  useRecoveryClock();
  vi.setSystemTime(new Date("2026-02-01T02:00:00Z"));
  const save = () => saveWorkspace(h.base, lead.getState());
  const h = setupProjects(() => {
    save();
  });
  const { lead } = h.create("night shift");
  h.host.saveWorkspaceNow = (w) => {
    saveWorkspace(h.base, w.getState());
  };
  const session = h.session(lead);
  session.getState().config.backend = backend;
  const agentId = [...lead.agents.keys()][0];
  const send = vi.spyOn(session, "send");
  await lead.sendMessage("original request");
  failNetwork(session);
  const original = lead.messages.find((m) => m.kind === "user")!;
  const outage = lead.leadOutage!;
  expect(outage.phase).toBe("waiting");
  saveIndex(h.base, [lead.id]);
  return { ...h, lead, session, agentId, original, outage, send };
}

afterEach(() => vi.useRealTimers());

it("pairs a queued quoted message with outage context and dispatches it before the old timer", async () => {
  const h = await waitingLead();
  h.lead.pauseAgent(h.agentId, Date.now() + 1000);
  await h.lead.sendMessage("follow-up", h.agentId, undefined, {
    messageId: h.original.id,
    agentId: null,
    content: h.original.content,
  });
  const [panel, queued] = h.lead.messages.slice(-2);
  expect(panel.from?.role).toBe("panel");
  expect(queued.forwardRef?.messageId).toBe(h.original.id);
  expect(queued.status).toBe("queued");
  expect(h.lead.isNetworkWaiting(h.agentId)).toBe(false);
  expect(h.lead.leadOutage?.batch).toMatchObject({
    manual: true,
    id: queued.queuedEnvelope?.reportId,
  });
  await vi.advanceTimersByTimeAsync(1000);
  h.lead.endPause(h.agentId);
  await vi.advanceTimersByTimeAsync(0);
  const input = expect(h.send.mock.lastCall?.[0]);
  input.toHaveProperty("text", expect.stringContaining(h.original.content));
  input.toHaveProperty("panelContext", panel.content);
  h.endTurn(h.lead);
  await vi.advanceTimersByTimeAsync(h.outage.next - Date.now());
  expect(h.send).toHaveBeenCalledTimes(2);
  expect(h.lead.leadOutage).toBeUndefined();
});

it("releases a held outage on quoted send without pairing or suppressing inbox drain", async () => {
  const h = await waitingLead();
  h.manager.recovery.stop(h.lead);
  const drain = vi.spyOn(h.manager, "leadAgentsChanged");
  await h.lead.sendMessage("follow-up", h.agentId, undefined, {
    messageId: h.original.id,
    agentId: null,
    content: h.original.content,
  });
  expect(h.lead.leadOutage).toBeUndefined();
  const input = expect(h.send.mock.lastCall?.[0]);
  input.toHaveProperty("text", expect.stringContaining(h.original.content));
  input.not.toHaveProperty("panelContext");
  expect(drain).toHaveBeenCalledWith(h.lead);
});

it.each([
  ["pi", "/skill:example argument", "waiting"],
  ["codex", "/compact", "held"],
] as const)(
  "dispatches %s %s unchanged after releasing a %s outage",
  async (backend, command, phase) => {
    const h = await waitingLead(backend);
    if (phase === "held") h.manager.recovery.stop(h.lead);
    h.lead.pauseAgent(h.agentId, Date.now() + 1000);
    await h.lead.sendMessage(command);
    expect(h.lead.leadOutage).toBeUndefined();
    expect(h.lead.isNetworkWaiting(h.agentId)).toBe(false);
    expect(h.lead.messages.at(-1)).toMatchObject({ status: "queued" });
    await vi.advanceTimersByTimeAsync(1000);
    h.lead.endPause(h.agentId);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.send.mock.lastCall?.[0]).toMatchObject({ text: command });
    expect(h.send.mock.lastCall?.[0]).not.toHaveProperty("panelContext");
    expect(h.send.mock.lastCall?.[0]).not.toHaveProperty("recovery");
    await vi.advanceTimersByTimeAsync(h.outage.next - Date.now());
    expect(h.send).toHaveBeenCalledTimes(2);
  },
);

it("leaves local slash commands outside manual recovery admission", async () => {
  const h = await waitingLead("pi");
  await h.lead.sendMessage("/context");
  expect(h.lead.leadOutage).toBe(h.outage);
  expect(h.lead.isNetworkWaiting(h.agentId)).toBe(true);
  expect(h.send).toHaveBeenCalledTimes(1);
});
