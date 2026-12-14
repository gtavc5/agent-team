import { setLocaleOverride, resetLocaleForTests } from "../src/ui/i18n";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScheduledMessage } from "../../shared/schedule";
import {
  formatNextScheduleTime,
  localOccurrences,
  schedulePreset,
  utcOffset,
} from "../src/composer/scheduleTime";
import { type FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { advanceTime, flushEffects } from "./helpers/appTestKit";
import { agent, message, newMessageFrame, workspace } from "./helpers/fixtures";
import { stubHealth } from "./helpers/sidebar";
import { setupProjectApp, resetProjectApp } from "./helpers/projectApp";
import { latestSocket, mountStateApp, openSocket, receive } from "./helpers/stateTestKit";

const a = agent("a", { name: "Alpha" });
const b = agent("b", { name: "Beta", isDefault: false });
const active = workspace("active", { agents: [a, b] });
const other = workspace("other", { agents: [b] });
const originalTimeZone = process.env.TZ ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
const wall = "2030-01-01T15:10";
const runAt = Date.parse(`${wall}Z`);
const display = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "UTC",
}).format(runAt);
const schedule = (
  id: string,
  status: ScheduledMessage["status"],
  workspaceId = active.id,
  at = runAt,
): ScheduledMessage => ({
  id,
  status,
  workspaceId,
  text: `${id} prompt`,
  trigger: { kind: "once", runAt: at },
  createdAt: 1,
  createdBy: "user",
  triggerId: `trigger-${id}`,
});
const boot = () => mountStateApp(initFrame([active, other]));
const reply = (sock: FakeSocket, frame: object) => flushEffects(() => sock.receive(frame));
const trigger = () => document.querySelector<HTMLButtonElement>(".composer-schedule-trigger");
const clockButton = () =>
  screen.queryByRole<HTMLButtonElement>("button", { name: "Schedule a message" });
const fill = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const openForm = () => {
  const input = document.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
  input.focus();
  fill(input, "/sched");
  expect(screen.getByText("/schedule")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter" });
  const form = within(screen.getByRole("dialog", { name: "Schedule a message" }));
  const button = (name = "Schedule message") =>
    form.getByRole<HTMLButtonElement>("button", { name });
  return { ...form, button, text: form.getByLabelText<HTMLTextAreaElement>("Message") };
};

beforeEach(() => {
  vi.stubEnv("TZ", "UTC");
  setupProjectApp();
  stubHealth();
  vi.setSystemTime(new Date("2029-01-01"));
  localStorage.setItem("activeWsId", active.id);
});
afterEach(() => {
  resetLocaleForTests();
  // Windows retains the last active zone when Node deletes an originally unset TZ.
  vi.stubEnv("TZ", originalTimeZone);
  vi.unstubAllEnvs();
  resetProjectApp();
});

it("rounds local quarters, advances calendar dates across DST, and resolves both lengths of fold", () => {
  vi.stubEnv("TZ", "America/New_York");
  const quarters = { "13:07": "01T13:30", "13:00": "01T13:15", "23:50": "02T00:15" };
  for (const [time, expected] of Object.entries(quarters)) {
    const now = Date.parse(`2026-06-01T${time}`);
    expect(schedulePreset("default", now).wall).toBe(`2026-06-${expected}`);
  }
  for (const [day, hours] of Object.entries({ "2026-03-07": 23, "2026-10-31": 25 })) {
    const now = +new Date(`${day}T09:00`);
    expect(schedulePreset("tomorrow", now).pinned).toBe(now + hours * 3_600_000);
    expect(schedulePreset("15m", now).pinned).toBe(now + 15 * 60_000);
    expect(schedulePreset("hour", now).pinned).toBe(now + 3_600_000);
    expect(schedulePreset("3h", now).pinned).toBe(now + 3 * 3_600_000);
  }
  expect(localOccurrences("2026-03-08T02:30")).toEqual([]);
  expect(localOccurrences("2026-11-01T01:30").map(utcOffset)).toEqual(["UTC−4", "UTC−5"]);
  vi.stubEnv("TZ", "Australia/Lord_Howe");
  expect(localOccurrences("2026-04-05T01:45").map(utcOffset)).toEqual(["UTC+11", "UTC+10:30"]);
  vi.stubEnv("TZ", "UTC");
  expect(utcOffset(runAt)).toBe("UTC+0");
  const sameDay = Date.parse("2029-01-01T21:30:00Z");
  const todayRef = Date.parse("2029-01-01T10:00:00Z");
  expect(formatNextScheduleTime(sameDay, todayRef)).toBe(
    new Intl.DateTimeFormat(undefined, { timeStyle: "short", timeZone: "UTC" }).format(sameDay),
  );
  expect(formatNextScheduleTime(runAt, todayRef)).toBe(display);
});

it.each(["default", "hour", "first", "second"])(
  "submits the exact fall-back instant (%s)",
  async (choice) => {
    vi.stubEnv("TZ", "America/New_York");
    const now = Date.parse("2026-11-01T01:48:12.345-04:00");
    vi.setSystemTime(now);
    const { sock } = boot();
    const form = openForm();
    const field = form.getByLabelText<HTMLInputElement>("Local time (UTC−5)");
    expect(field.value).toBe("2026-11-01T01:15");
    fill(form.text, "follow up");
    if (choice !== "default") fireEvent.click(form.button("+1h"));
    expect(form.queryByRole("radiogroup")).toBeNull();
    let expected = choice === "default" ? Date.parse("2026-11-01T01:15-05:00") : now + 3_600_000;
    if (choice === "first" || choice === "second") {
      const invalid = { "2027-03-14T02:30": "does not exist", "2027-11-07T01:48": "occurs twice" };
      for (const [wall, reason] of Object.entries(invalid)) {
        fill(field, wall);
        fireEvent.click(form.button());
        expect(form.getByRole("alert").textContent).toContain(reason);
      }
      const first = choice === "first";
      const name = first ? "First (UTC−4)" : "Second (UTC−5)";
      fireEvent.click(form.getByRole("radio", { name }));
      expected = Date.parse(`2027-11-07T01:48${first ? "-04:00" : "-05:00"}`);
    }
    expect(sock.frames("schedule_create")).toEqual([]);
    fireEvent.click(form.button());
    const [{ requestId, runAt }] = sock.frames("schedule_create");
    expect(runAt).toBe(expected);
    await reply(sock, { type: "schedule_created", requestId, runAt });
  },
);

it("opens the required-input form locally and confirms the server's acknowledged time", async () => {
  const { sock } = boot();
  expect(trigger()).toBeNull();
  const form = openForm();
  const { text } = form;
  const time = form.getByLabelText<HTMLInputElement>(/^Local time/);
  expect(document.activeElement).toBe(text);
  expect(text.required && time.required).toBe(true);
  fill(text, "Follow up tomorrow");
  fireEvent.click(form.button("+15m"));
  expect(time.value).toBe(schedulePreset("15m").wall);
  fireEvent.click(form.button("+3h"));
  expect(time.value).toBe(schedulePreset("3h").wall);
  fireEvent.click(form.button("Tomorrow at 9"));
  expect(time.value).toBe(schedulePreset("tomorrow").wall);
  expect(sock.frames("schedule_create")).toEqual([]);
  fill(time, wall);
  fill(form.getByLabelText("Agent"), b.id);
  fireEvent.click(form.button());
  const [frame] = sock.frames("schedule_create");
  const { requestId } = frame;
  expect(typeof requestId).toBe("string");
  expect(frame).toEqual({
    type: "schedule_create",
    workspaceId: active.id,
    text: "Follow up tomorrow",
    runAt,
    agentId: b.id,
    requestId,
  });
  expect(sock.frames("send_message")).toEqual([]);
  const ack = { type: "schedule_created", workspaceId: active.id, id: "one", runAt };
  receive(sock, { ...ack, requestId: "not-this-request" });
  expect(form.button("Scheduling…")).toBeTruthy();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await reply(sock, { type: "error", requestId, message: "Could not schedule" });
  expect(form.getByRole("alert").textContent).toBe("Could not schedule");
  expect(text.value).toBe("Follow up tomorrow");
  expect(error).toHaveBeenCalledWith("[server]", "Could not schedule");
  error.mockRestore();
  fireEvent.click(form.button());
  await reply(sock, { ...ack, requestId: sock.frames("schedule_create")[1].requestId });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText(`Message scheduled for ${display}.`)).toBeTruthy();
});

it("keeps an unconfirmed schedule visible after its acknowledgement arrives late", async () => {
  const { sock } = boot();
  const form = openForm();
  fill(form.text, "Keep my text");
  fireEvent.click(form.button());
  const [{ requestId, runAt }] = sock.frames("schedule_create");
  await flushEffects(() => advanceTime(9_999));
  expect(form.button("Scheduling…").disabled).toBe(true);
  await flushEffects(() => advanceTime(1));
  await reply(sock, { type: "schedule_created", requestId, runAt });
  expect(screen.getByRole("alert").textContent).toContain("Could not confirm scheduling");
});

it("does not replay an unconfirmed creation across reconnect", async () => {
  const { sock } = boot();
  const form = openForm();
  fill(form.text, "Keep my text");
  fill(form.getByLabelText(/^Local time/), wall);
  fireEvent.click(form.button());
  await flushEffects(() => sock.drop());
  expect(form.getByRole("alert").textContent).toContain("Could not confirm scheduling");
  advanceTime(2_000);
  const reconnected = latestSocket();
  await flushEffects(() => openSocket(reconnected, initFrame([active, other])));
  expect(reconnected.frames("schedule_create")).toEqual([]);
  expect(form.button().disabled).toBe(true);
});

it("keeps schedule actions, transcript provenance and background attention in sync with snapshots", async () => {
  const { sock, view } = boot();
  const schedules = [
    schedule("future", "scheduled"),
    schedule("due", "due_waiting"),
    schedule("late", "missed"),
    schedule("sent", "dispatched"),
  ];
  const updates = [
    { ...active, schedules },
    { ...other, schedules: [schedule("background", "missed", other.id)] },
  ];
  const sent = message("sent", {
    kind: "user",
    content: "Delivered prompt",
    triggerId: "trigger-sent",
  });
  const update = (workspace: typeof active) => ({ type: "workspace_updated", workspace });
  const delivered = newMessageFrame(active.id, sent);
  receive(sock, messagePage(active.id, []), ...updates.map(update), delivered);
  const attentionButton = (name: RegExp) => screen.getByRole("button", { name });
  const exercise = () => {
    expect(
      attentionButton(/1 background session needs attention, 1 with missed schedules/),
    ).toBeTruthy();
    const badge = document.querySelector(".task-item:not(.active) .attention-missed");
    expect(badge?.textContent).toBe("Missed schedule");
    const sentRow = document.querySelector<HTMLElement>("#msg-sent")!;
    expect(within(sentRow).getByText("Scheduled")).toBeTruthy();
    expect(sentRow.querySelector(".message-scheduled")?.textContent).toContain("⏰");
    expect(sentRow.querySelector(".banner-wakeup")).toBeNull();
    expect(trigger()?.className).toContain("has-missed");
    expect(trigger()?.textContent?.trim()).toBe("3 unsent");
    fireEvent.click(trigger()!);
    const list = within(screen.getByRole("group", { name: "Scheduled messages" }));
    expect(list.queryByText("sent prompt")).toBeNull();
    expect(list.getByText("Waiting to send")).toBeTruthy();
    expect(list.getAllByText(display)).toHaveLength(3);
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
  const { sock: fresh } = mountStateApp(initFrame(updates));
  receive(fresh, messagePage(active.id, [sent]));
  exercise();
  expect(fresh.frames(...actions)).toEqual(liveFrames);
  await flushEffects(() => receive(fresh, update(active), update(other)));
  expect(trigger()).toBeNull();
  expect(attentionButton(/no background sessions need attention/)).toBeTruthy();
});

it("shows time-first purple next-time trigger for single and multiple pending schedules", () => {
  const { sock } = boot();
  const todayAt = Date.parse("2029-01-01T21:30:00Z");
  const todayText = new Intl.DateTimeFormat(undefined, {
    timeStyle: "short",
    timeZone: "UTC",
  }).format(todayAt);
  const laterAt = Date.parse("2030-01-01T15:10:00Z");

  receive(sock, {
    type: "workspace_updated",
    workspace: { ...active, schedules: [schedule("today", "scheduled", active.id, todayAt)] },
  });
  expect(trigger()?.className).not.toContain("has-missed");
  expect(trigger()?.querySelector(".composer-schedule-time")?.textContent).toBe(todayText);
  expect(trigger()?.querySelector(".composer-schedule-count")).toBeNull();

  receive(sock, {
    type: "workspace_updated",
    workspace: {
      ...active,
      schedules: [
        schedule("later", "scheduled", active.id, laterAt),
        schedule("today", "scheduled", active.id, todayAt),
      ],
    },
  });
  expect(trigger()?.className).not.toContain("has-missed");
  expect(trigger()?.querySelector(".composer-schedule-time")?.textContent).toBe(todayText);
  expect(trigger()?.querySelector(".composer-schedule-count")?.textContent).toBe("· 2");
});

it("preserves composer drafts, smart-focuses the dialog, and never leaks /schedule", async () => {
  const { sock } = boot();
  const input = document.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
  expect(clockButton()).toBeTruthy();

  // Empty composer via clock button focuses the Message textarea.
  fireEvent.click(clockButton()!);
  let dialog = within(screen.getByRole("dialog", { name: "Schedule a message" }));
  expect(document.activeElement).toBe(dialog.getByLabelText("Message"));
  fireEvent.click(dialog.getByRole("button", { name: "Close" }));

  // Typing /schedule and clicking clock does not leak /schedule into the dialog.
  fill(input, "/schedule");
  fireEvent.click(clockButton()!);
  dialog = within(screen.getByRole("dialog", { name: "Schedule a message" }));
  expect(dialog.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("");
  expect(document.activeElement).toBe(dialog.getByLabelText("Message"));
  fireEvent.click(dialog.getByRole("button", { name: "Close" }));
  expect(input.value).toBe("/schedule");

  // Triggering /schedule via Enter clears only the command and opens empty.
  fireEvent.keyDown(input, { key: "Enter" });
  dialog = within(screen.getByRole("dialog", { name: "Schedule a message" }));
  expect(input.value).toBe("");
  expect(dialog.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("");
  fireEvent.click(dialog.getByRole("button", { name: "Close" }));

  // Non-command draft is copied into the dialog without clearing composer, focuses time input,
  // and stays intact on cancel.
  fill(input, "Deploy after CI turns green");
  fireEvent.click(clockButton()!);
  expect(input.value).toBe("Deploy after CI turns green");
  dialog = within(screen.getByRole("dialog", { name: "Schedule a message" }));
  expect(dialog.getByLabelText<HTMLTextAreaElement>("Message").value).toBe(
    "Deploy after CI turns green",
  );
  expect(document.activeElement).toBe(dialog.getByLabelText(/^Local time/));
  fireEvent.click(dialog.getByRole("button", { name: "Close" }));
  expect(input.value).toBe("Deploy after CI turns green");

  // Submitting clears the composer draft when it still matches the copied draft.
  fireEvent.click(clockButton()!);
  dialog = within(screen.getByRole("dialog", { name: "Schedule a message" }));
  fireEvent.click(dialog.getByRole("button", { name: "Schedule message" }));
  const [firstCreate] = sock.frames("schedule_create");
  expect(firstCreate.text).toBe("Deploy after CI turns green");
  await reply(sock, {
    type: "schedule_created",
    requestId: firstCreate.requestId,
    runAt: firstCreate.runAt,
  });
  expect(input.value).toBe("");

  // If the composer draft changed before schedule_created resolves, keep the newer draft.
  fill(input, "Original draft");
  fireEvent.click(clockButton()!);
  dialog = within(screen.getByRole("dialog", { name: "Schedule a message" }));
  fireEvent.click(dialog.getByRole("button", { name: "Schedule message" }));
  fill(input, "Edited while waiting");
  const [, secondCreate] = sock.frames("schedule_create");
  await reply(sock, {
    type: "schedule_created",
    requestId: secondCreate.requestId,
    runAt: secondCreate.runAt,
  });
  expect(input.value).toBe("Edited while waiting");
});

it("keeps the schedule draft and focused time when the language changes", () => {
  boot();
  const form = openForm();
  fill(form.text, "中文 reminder");
  const time = form.getByLabelText<HTMLInputElement>(/^Local time/);
  time.focus();
  const wall = time.value;
  act(() => setLocaleOverride("zh-CN"));
  expect(screen.getByRole("dialog", { name: "定时发送消息" })).toBeTruthy();
  expect(form.getByLabelText("消息")).toBe(form.text);
  expect(form.text.value).toBe("中文 reminder");
  expect(document.activeElement).toBe(time);
  expect(time.value).toBe(wall);
  expect(form.getByRole("button", { name: "定时发送" })).toBeTruthy();
});
