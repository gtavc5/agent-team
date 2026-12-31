import { setLocaleOverride, resetLocaleForTests } from "../src/ui/i18n";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agent, workspace } from "./helpers/fixtures";
import { stubHealth } from "./helpers/sidebar";
import { setupProjectApp, resetProjectApp, bootProjectApp } from "./helpers/projectApp";

const active = workspace("active", { agents: [agent("a")] });
const fill = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const openForm = async () => {
  const input = document.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
  input.focus();
  fill(input, "/sched");
  expect(screen.getByText("/schedule")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter" });
  await act(() => vi.dynamicImportSettled());
  const form = within(screen.getByRole("dialog", { name: "Schedule a message" }));
  return { ...form, text: form.getByLabelText<HTMLTextAreaElement>("Message") };
};

beforeEach(() => {
  setupProjectApp();
  stubHealth();
});
afterEach(() => {
  act(() => resetLocaleForTests());
  resetProjectApp();
});
it("keeps the schedule draft and focused time when the language changes", async () => {
  bootProjectApp([active], [], active.id);
  const form = await openForm();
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
