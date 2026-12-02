import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScheduledMessage } from "../../shared/schedule";
import { initFrame, messagePage } from "./fakeSocket";
import { advanceTime, flushEffects } from "./helpers/appTestKit";
import { agent, message, newMessageFrame, workspace } from "./helpers/fixtures";
import { setupProjectApp, resetProjectApp } from "./helpers/projectApp";
import { latestSocket, mountStateApp, openSocket, receive } from "./helpers/stateTestKit";

const a = agent("a", { name: "Alpha" });
const b = agent("b", { name: "Beta", isDefault: false });
const active = workspace("active", { agents: [a, b] });
const other = workspace("other", { agents: [b] });
const runAt = new Date("2030-01-01T15:10").getTime();
const schedule = (
  id: string,
  status: ScheduledMessage["status"],
  workspaceId = active.id,
): ScheduledMessage => ({
  id,
  status,
  workspaceId,
  text: `${id} prompt`,
  trigger: { kind: "once", runAt },
  createdAt: 1,
  createdBy: "user",
  triggerId: `trigger-${id}`,
});
const boot = () => mountStateApp(initFrame([active, other]));
const trigger = () => screen.queryByRole("button", { name: /^(Scheduled \d+|\d+ unsent)$/ });
const openForm = () => {
  const input = document.querySelector("textarea.chat-input")!;
  (input as HTMLTextAreaElement).focus();
  fireEvent.change(input, { target: { value: "/sched" } });
  expect(screen.getByText("/schedule")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter" });
  return within(screen.getByRole("dialog", { name: "Schedule a message" }));
};

beforeEach(() => {
  setupProjectApp();
  vi.setSystemTime(new Date("2029-01-01"));
  localStorage.setItem("activeWsId", active.id);
});
afterEach(resetProjectApp);

it("opens the required-input form locally and confirms the server's acknowledged time", async () => {
  const { sock } = boot();
  expect(trigger()).toBeNull();
  const form = openForm();
  const text = form.getByLabelText<HTMLTextAreaElement>("Message");
  const time = form.getByLabelText<HTMLInputElement>("Date and time (local)");
  expect(document.activeElement).toBe(text);
  expect(text.required && time.required).toBe(true);
  fireEvent.change(text, { target: { value: "Follow up tomorrow" } });
  fireEvent.change(time, { target: { value: "2030-01-01T15:10" } });
  fireEvent.change(form.getByLabelText("Agent"), { target: { value: b.id } });
  fireEvent.click(form.getByRole("button", { name: "Schedule message" }));
  const [frame] = sock.frames("schedule_create");
  expect(typeof frame.requestId).toBe("string");
  expect(frame).toEqual({
    type: "schedule_create",
    workspaceId: active.id,
    text: "Follow up tomorrow",
    runAt,
    agentId: b.id,
    requestId: frame.requestId,
  });
  expect(sock.frames("send_message")).toEqual([]);
  const ack = { type: "schedule_created", workspaceId: active.id, id: "one", runAt };
  receive(sock, { ...ack, requestId: "not-this-request" });
  expect(form.getByRole("button", { name: "Scheduling…" })).toBeTruthy();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await flushEffects(() =>
    sock.receive({ type: "error", requestId: frame.requestId, message: "Could not schedule" }),
  );
  expect(form.getByRole("alert").textContent).toBe("Could not schedule");
  expect(text.value).toBe("Follow up tomorrow");
  expect(error).toHaveBeenCalledWith("[server]", "Could not schedule");
  error.mockRestore();
  fireEvent.click(form.getByRole("button", { name: "Schedule message" }));
  await flushEffects(() =>
    sock.receive({ ...ack, requestId: sock.frames("schedule_create")[1].requestId }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.getByText(`Message scheduled for ${new Date(runAt).toLocaleString()}.`),
  ).toBeTruthy();
});

it("does not replay an unconfirmed creation across reconnect", async () => {
  const { sock } = boot();
  const form = openForm();
  fireEvent.change(form.getByLabelText("Message"), { target: { value: "Keep my text" } });
  fireEvent.change(form.getByLabelText("Date and time (local)"), {
    target: { value: "2030-01-01T15:10" },
  });
  fireEvent.click(form.getByRole("button", { name: "Schedule message" }));
  await flushEffects(() => sock.drop());
  expect(form.getByRole("alert").textContent).toContain("Could not confirm scheduling");
  advanceTime(2_000);
  const reconnected = latestSocket();
  act(() => openSocket(reconnected, initFrame([active, other])));
  expect(reconnected.frames("schedule_create")).toEqual([]);
  expect(form.getByRole<HTMLButtonElement>("button", { name: "Schedule message" }).disabled).toBe(
    true,
  );
});

it("keeps schedule actions, transcript provenance and background attention in sync with snapshots", () => {
  const { sock, view } = boot();
  const updates = {
    active: {
      ...active,
      schedules: [
        schedule("future", "scheduled"),
        schedule("due", "due_waiting"),
        schedule("late", "missed"),
        schedule("sent", "dispatched"),
      ],
    },
    other: { ...other, schedules: [schedule("background", "missed", other.id)] },
  };
  const sent = message("sent", {
    kind: "user",
    content: "Delivered prompt",
    triggerId: "trigger-sent",
  });
  const update = (workspace: typeof active) => ({ type: "workspace_updated", workspace });
  receive(
    sock,
    messagePage(active.id, []),
    update(updates.active),
    update(updates.other),
    newMessageFrame(active.id, sent),
  );
  const exercise = () => {
    expect(
      screen.getByRole("button", {
        name: /1 background session needs attention, 1 with missed schedules/,
      }),
    ).toBeTruthy();
    expect(document.querySelector(".task-item:not(.active) .attention-missed")?.textContent).toBe(
      "Missed schedule",
    );
    expect(within(document.querySelector("#msg-sent")!).getByText("Scheduled")).toBeTruthy();
    expect(trigger()?.textContent?.trim()).toBe("3 unsent");
    fireEvent.click(trigger()!);
    const list = within(screen.getByRole("group", { name: "Scheduled messages" }));
    expect(list.queryByText("sent prompt")).toBeNull();
    expect(list.getByText("Waiting to send")).toBeTruthy();
    for (const [index, action] of ["Cancel", "Cancel", "Send now", "Dismiss"].entries()) {
      const row = list.getAllByRole("listitem")[Math.min(index, 2)];
      fireEvent.click(within(row).getByRole("button", { name: action }));
    }
    fireEvent.keyDown(trigger()!, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Scheduled messages" })).toBeNull();
  };
  exercise();
  const actions = ["schedule_cancel", "schedule_send_now", "schedule_dismiss"];
  const liveFrames = sock.frames(...actions);
  expect(liveFrames.map(({ type, id }) => [type, id])).toEqual([
    ["schedule_cancel", "future"],
    ["schedule_cancel", "due"],
    ["schedule_send_now", "late"],
    ["schedule_dismiss", "late"],
  ]);
  view.unmount();
  const { sock: fresh } = mountStateApp(initFrame([updates.active, updates.other]));
  receive(fresh, messagePage(active.id, [sent]));
  exercise();
  expect(fresh.frames(...actions)).toEqual(liveFrames);
  receive(fresh, update(active), update(other));
  expect(trigger()).toBeNull();
  expect(
    screen.getByRole("button", { name: /no background sessions need attention/ }),
  ).toBeTruthy();
});
