import { setLocaleOverride, resetLocaleForTests } from "../src/ui/i18n";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScheduledMessage } from "../../shared/schedule";
import { initFrame, messagePage } from "./fakeSocket";
import { flushEffects } from "./helpers/appTestKit";
import { agent, workspace } from "./helpers/fixtures";
import { stubHealth } from "./helpers/sidebar";
import { setupProjectApp, resetProjectApp } from "./helpers/projectApp";
import { mountStateApp, receive } from "./helpers/stateTestKit";

const a = agent("a", { name: "Alpha" });
const b = agent("b", { name: "Beta", isDefault: false });
const active = workspace("active", { agents: [a, b] });
const other = workspace("other", { agents: [b] });
const originalTimeZone = process.env.TZ ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
const wall = "2030-01-01T15:10";
const runAt = Date.parse(`${wall}Z`);
const boot = () => mountStateApp(initFrame([active, other]));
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

it.each(["first", "second"])("submits the exact fall-back instant (%s)", (choice) => {
  vi.stubEnv("TZ", "America/New_York");
  const now = Date.parse("2026-11-01T01:48:12.345-04:00");
  vi.setSystemTime(now);
  const { sock } = boot();
  const form = openForm();
  const field = form.getByLabelText<HTMLInputElement>("Local time (UTC−5)");
  fill(form.text, "follow up");
  const invalid = { "2027-03-14T02:30": "does not exist", "2027-11-07T01:48": "occurs twice" };
  for (const [wall, reason] of Object.entries(invalid)) {
    fill(field, wall);
    fireEvent.click(form.button());
    expect(form.getByRole("alert").textContent).toContain(reason);
  }
  const first = choice === "first";
  const name = first ? "First (UTC−4)" : "Second (UTC−5)";
  fireEvent.click(form.getByRole("radio", { name }));
  const expected = Date.parse(`2027-11-07T01:48${first ? "-04:00" : "-05:00"}`);
  expect(sock.frames("schedule_create")).toEqual([]);
  fireEvent.click(form.button());
  expect(sock.frames("schedule_create")).toMatchObject([{ runAt: expected }]);
});

it("counts missed schedules in both the current and background session after reconnect", async () => {
  const { sock, view } = boot();
  const updates = [active, other].map((w) => ({
    ...w,
    schedules: [
      {
        id: "late-" + w.id,
        workspaceId: w.id,
        status: "missed",
        text: "Review",
        trigger: { kind: "once", runAt },
        createdAt: 1,
        createdBy: "user",
        triggerId: "late-" + w.id,
      } satisfies ScheduledMessage,
    ],
  }));
  const update = (workspace: typeof active) => ({ type: "workspace_updated", workspace });
  const check = () => {
    expect(
      screen.getByRole("button", { name: /2 sessions need attention, 2 with missed schedules/ }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Needs you" }).textContent).toContain("2");
  };
  receive(sock, messagePage(active.id, []), ...updates.map(update));
  check();
  view.unmount();
  const { sock: fresh } = mountStateApp(initFrame(updates));
  receive(fresh, messagePage(active.id, []));
  check();
  await flushEffects(() => receive(fresh, update(active), update(other)));
  expect(screen.queryByRole("button", { name: "Needs you" })).toBeNull();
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
