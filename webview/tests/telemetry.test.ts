import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TELEMETRY_BODY_MAX, type TelemetryBatch } from "../../shared/telemetry";
import { configureTelemetry, recordTelemetry } from "../src/ui/telemetry";
import { ServerClient } from "../src/state/serverClient";
import { WsTransport } from "../src/state/wsTransport";
import pilot from "../../service/tests/corpus/anon-pilot.jsonl?raw";
import { summarizeMessages } from "../../service/src/workspace/summary";
import type { Message } from "../../service/src/workspace/types";
import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { workspace } from "./helpers/fixtures";
import { deferred } from "./helpers/deferred";
const post = vi.fn<typeof fetch>();
const beacon = vi.fn<(url: string, body: Blob) => boolean>();
const ok = new Response(null, { status: 204 });
const parse = (body: string) => JSON.parse(body) as TelemetryBatch;
const json = (i: number) => parse(post.mock.calls[i][1]!.body as string);
const hide = () => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("fetch", post.mockReset().mockResolvedValue(ok));
  vi.stubGlobal("navigator", { sendBeacon: beacon.mockReset() });
});
afterEach(() => {
  configureTelemetry(false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("counts direct commands and one stop for a multi-agent interrupt without payload data", async ({
  onTestFinished,
}) => {
  vi.stubGlobal("WebSocket", FakeSocket);
  const client = new ServerClient();
  onTestFinished(() => client.stop());
  client.start();
  const socket = FakeSocket.instances.at(-1)!;
  socket.open();
  const corpus = JSON.parse(pilot) as { workspaces: { messages: Message[] }[] };
  const [summary] = summarizeMessages(corpus.workspaces.flatMap((w) => w.messages));
  socket.receive(initFrame([workspace("w")]));
  socket.receive(messagePage("w", [summary]));
  configureTelemetry(true);
  client.setEffort("w", "a", "high");
  client.setReporting("w", true);
  void client.sendAside({ parentWorkspaceId: "w", anchorMessageId: "m", content: "private" });
  void client.inviteAsideAdvisor("w", { model: "model", name: "name", avatar: "", color: "" });
  void client.createSchedule("w", "private", Date.now());
  client.actOnSchedule("schedule_cancel", "w", "s");
  client.actOnSchedule("schedule_send_now", "w", "s");
  client.actOnSchedule("schedule_dismiss", "w", "s");
  client.renameProject("p", "name");
  client.archiveProject("p", true);
  client.sealProject("p");
  client.deleteProject("p");
  client.purgeArchived("p");
  client.interrupt("w", ["a", "b"]);
  expect(socket.frames("interrupt")).toHaveLength(2);
  client.loadMessageDetails("w", summary.id);
  client.refreshQuota(false);
  client.refreshQuota(true);
  void client.sendMessage("w", "private", undefined, undefined, undefined, "composer");
  client.archiveWorkspace("w");
  client.unarchiveWorkspace("w");
  void client.cancelQueued("w", "m");
  client.steerQueued("w", "other", "turn");
  client.abort("w");
  client.cancelSubagent("w", "a", "task");
  await vi.advanceTimersByTimeAsync(5000);
  const events = post.mock.calls.flatMap((_, index) => json(index).events);
  expect(events.map(({ ts: _, ...event }) => event)).toEqual(
    [
      "agent.effort",
      "agent.reporting",
      "aside.send",
      "aside.invite",
      "schedule.create",
      "schedule.cancel",
      "schedule.send_now",
      "schedule.dismiss",
      "project.rename",
      "project.archive",
      "project.seal",
      "project.delete",
      "workspace.purge_archived",
      "chat.stop",
      "trace.load_details",
      "quota.refresh",
      "chat.send",
      "workspace.archive",
      "workspace.restore",
      "chat.cancel_queued",
      "chat.steer_queued",
      "chat.stop",
      "chat.stop",
    ].map((action) => ({ layout: "narrow", outcome: "trigger", action })),
  );
});

it("excludes hydration, unforced refresh, caller-owned and internal frames even on attempted sends", async () => {
  const transport = new WsTransport({ onOpen() {}, onClose() {}, onFrame() {} });
  configureTelemetry(true);
  transport.send({ type: "load_message_details", workspaceId: "w", messageId: "m" });
  transport.send({ type: "refresh_quota", force: true });
  transport.send({ type: "refresh_quota", force: false }, true);
  transport.send({ type: "interrupt", workspaceId: "w" });
  transport.send({ type: "abort", workspaceId: "w" }, false);
  transport.send({ type: "search", query: "private" }, true);
  transport.send({ type: "mark_seen", workspaceId: "w" }, true);
  transport.send({
    type: "ui_dialog_response",
    workspaceId: "w",
    agentId: "a",
    requestId: "r",
    processGeneration: 1,
    value: "private",
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(json(0).events.map(({ action }) => action)).toEqual(["dialog.respond"]);
});

it.each([true, false])("flushes before BFCache despite a pending POST (%s)", async (accepted) => {
  const first = deferred<Response>();
  post.mockReturnValueOnce(first.promise);
  beacon.mockReturnValue(accepted);
  configureTelemetry(true);
  recordTelemetry("panel.agents");
  await vi.advanceTimersByTimeAsync(5000);
  const initial = json(0);
  expect(initial.tab_run_id).toMatch(/^[0-9a-f]{32}$/);
  const event = { layout: "narrow", action: "panel.agents", outcome: "trigger" };
  expect(initial.events).toEqual([{ ...event, ts: initial.events[0].ts }]);
  recordTelemetry("panel.files");
  hide();
  expect(beacon).toHaveBeenCalledExactlyOnceWith("api/telemetry", expect.any(Blob));
  const final = parse(await beacon.mock.calls[0][1].text());
  expect(final.tab_run_id).toBe(initial.tab_run_id);
  expect(final.events.map(({ action }) => action)).toEqual(["panel.files"]);
  if (!accepted) expect(json(1)).toEqual(final);
  const privacy = { keepalive: true, redirect: "error", referrerPolicy: "no-referrer" };
  expect(post).toHaveBeenLastCalledWith("api/telemetry", expect.objectContaining(privacy));
  first.resolve(ok);
  await first.promise;
  expect(post.mock.calls).toHaveLength(accepted ? 1 : 2);
});
it("discards private events while disabled and after opting out", async () => {
  recordTelemetry("panel.agents");
  configureTelemetry(true);
  recordTelemetry("panel.files");
  configureTelemetry(false);
  hide();
  await vi.advanceTimersByTimeAsync(5000);
  expect([post.mock.calls, beacon.mock.calls]).toEqual([[], []]);
  configureTelemetry(true);
  recordTelemetry("panel.agents");
  await vi.advanceTimersByTimeAsync(5000);
  expect(json(0).events.map(({ action }) => action)).toEqual(["panel.agents"]);
});

it("delivers long multilingual queries separately without losing the selection or neighboring actions", async () => {
  configureTelemetry(true);
  const query = "查找 会话 ".repeat(1400);
  const selected = { kind: "session", title: "Mobile search", rank: 3 };
  const detail = { visit: "a".repeat(32), mode: "All", query, elapsed_ms: 500, selected };
  recordTelemetry("search.palette", "activate", detail);
  recordTelemetry("search.palette", "activate", { ...detail, query: query.repeat(3) });
  recordTelemetry("panel.files");
  await vi.advanceTimersByTimeAsync(5000);
  const events = post.mock.calls.flatMap(([, init], i) => {
    expect(new Blob([init!.body as string]).size).toBeLessThanOrEqual(TELEMETRY_BODY_MAX);
    return json(i).events;
  });
  expect(events.map((e) => e.action).sort()).toEqual([
    "panel.files",
    "search.palette",
    "search.palette",
  ]);
  const searches = events.flatMap((e) => (e.search ? [e.search] : []));
  expect(searches.find((s) => !s.truncated)).toMatchObject({ query, selected });
  expect(searches.find((s) => s.truncated)).toMatchObject({
    query: query.slice(0, 4096),
    selected,
  });
});
