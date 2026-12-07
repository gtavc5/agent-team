import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TargetAgentSelect, type TargetAgentSelectProps } from "../src/composer/TargetAgentSelect";
import {
  clearConflictingMention,
  extractMentionName,
  findMentionedAgent,
  getDefaultAgent,
  resolveTargetState,
} from "../src/composer/targetRouting";
import { resetLocaleForTests, setLocaleOverride } from "../src/ui/i18n";
import { agent } from "./helpers/fixtures";

const lead = agent("lead", { name: "Lead" });
const coder = agent("coder", { name: "Coder", isDefault: false });
const agents = [lead, coder];
const onSelectTarget = vi.fn();
const picker = (fields: Partial<TargetAgentSelectProps> = {}) => (
  <TargetAgentSelect
    agents={agents}
    effectiveAgent={lead}
    lockedAgent={null}
    isMentionOverride={false}
    onSelectTarget={onSelectTarget}
    {...fields}
  />
);
const trigger = () => screen.getByRole("button");
const options = () => screen.getAllByRole("option");
const menu = () => screen.queryByRole("listbox");
const open = () => fireEvent.click(trigger());
afterEach(() => {
  cleanup();
  resetLocaleForTests();
  onSelectTarget.mockClear();
});

it.each([
  ["@Coder fix this", "Coder", coder],
  ["please @Coder fix this", "Coder", coder],
  ["  @Lead", "Lead", lead],
  ["@Nobody hi", "Nobody", null],
  ["foo@bar is not a mention", null, null],
  ["plain text", null, null],
  ["", null, null],
] as const)("parses the first mention in %j", (text, token, who) => {
  expect(extractMentionName(text)).toBe(token);
  expect(findMentionedAgent(text, agents)).toBe(who);
  expect(findMentionedAgent(text, [])).toBeNull();
});
it("prefers the default agent, then the first remaining agent", () => {
  for (const list of [agents, [coder, lead]]) expect(getDefaultAgent(list)).toBe(lead);
  expect(getDefaultAgent([coder])).toBe(coder);
  expect(getDefaultAgent([])).toBeNull();
});
it.each([
  [null, "hello", lead, null, null],
  ["coder", "hello", coder, coder, null],
  ["lead", "hello", lead, lead, null],
  ["coder", "@Lead take this", lead, coder, lead],
  ["coder", "@Coder hi", coder, coder, coder],
  [null, "@Lead hi", lead, null, lead],
  [null, "@Nobody hi", lead, null, null],
  ["gone", "hello", lead, null, null],
  [undefined, "hello", lead, null, null],
] as const)("resolves lock %s for %j", (lock, text, effective, locked, mention) => {
  expect(resolveTargetState(agents, lock, text)).toEqual({
    effectiveAgent: effective,
    lockedAgent: locked,
    mentionedAgent: mention,
    targetAgents: [effective],
    isMentionOverride: !!mention && mention !== (locked ?? lead),
    sendTarget: !mention && locked === coder ? coder.id : undefined,
  });
});
it("has no destination in an empty room", () => {
  expect(resolveTargetState([], "coder", "@Coder hi")).toEqual({
    effectiveAgent: null,
    lockedAgent: null,
    mentionedAgent: null,
    targetAgents: [],
    isMentionOverride: false,
    sendTarget: undefined,
  });
});
it.each([
  ["  @Coder please fix", lead, "please fix"],
  ["@Coder fix", lead, "fix"],
  ["@Lead hi", lead, "@Lead hi"],
  ["@foo hi", lead, "@foo hi"],
  ["please @Coder fix", lead, "please @Coder fix"],
  ["  @Lead hi", coder, "hi"],
] as const)("clears only conflicting leading mentions: %j", (text, target, expected) =>
  expect(clearConflictingMention(text, target, agents)).toBe(expected),
);

it.each([
  [[], null],
  [[lead], lead],
  [agents, null],
] as const)("hides the picker when no choice is possible", (available, effectiveAgent) => {
  expect(
    render(picker({ agents: [...available], effectiveAgent })).container.querySelector(
      ".target-select",
    ),
  ).toBeNull();
});
it.each([false, true])("marks the effective option and dispatches a pick (locked=%s)", (locked) => {
  render(picker(locked ? { lockedAgent: coder, effectiveAgent: coder } : {}));
  const name = locked ? "Coder" : "Lead";
  expect(trigger().getAttribute("aria-label")).toBe(`Send target: ${name} (click to switch)`);
  expect(trigger().querySelector(".target-select-name")?.textContent).toBe(name);
  expect(trigger().classList.contains("is-locked")).toBe(locked);
  expect(trigger().classList.contains("is-override")).toBe(false);
  expect(menu()).toBeNull();
  open();
  expect(menu()).toBeTruthy();
  expect(options()[0].textContent).toContain("default");
  expect(options().map((o) => o.getAttribute("aria-selected"))).toEqual([
    String(!locked),
    String(locked),
  ]);
  fireEvent.click(options()[locked ? 0 : 1]);
  expect(onSelectTarget).toHaveBeenCalledWith(locked ? null : coder.id);
  expect(menu()).toBeNull();
});
it("closes on toggle, outside pointerdown, Escape, and becoming disabled", () => {
  const view = render(picker());
  const button = trigger();
  open();
  open();
  expect(menu()).toBeNull();
  open();
  fireEvent.pointerDown(document.body);
  expect(menu()).toBeNull();
  open();
  options()[0].focus();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(button);
  open();
  view.rerender(picker({ disabled: true }));
  expect(menu()).toBeNull();
  open();
  expect(menu()).toBeNull();
});
it("cycles keyboard focus through the options", () => {
  render(picker());
  open();
  trigger().focus();
  for (const [key, index] of [
    ["ArrowDown", 0],
    ["ArrowDown", 1],
    ["ArrowUp", 0],
  ] as const) {
    fireEvent.keyDown(document.activeElement!, { key });
    expect(document.activeElement).toBe(options()[index]);
  }
});
it.each([null, lead])(
  "makes a mention override visible instead of its underlying lock",
  (lockedAgent) => {
    render(picker({ isMentionOverride: true, effectiveAgent: coder, lockedAgent }));
    const button = trigger();
    expect(button.classList.contains("is-override")).toBe(true);
    expect(button.classList.contains("is-locked")).toBe(false);
    expect(button.getAttribute("aria-label")).toBe(
      "Sending to @Coder via mention (click to change locked target)",
    );
    open();
    for (const label of ["Send messages to", "default", "@Coder in input overrides this message"])
      expect(screen.getByText(label)).toBeTruthy();
    act(() => setLocaleOverride("zh-CN"));
    expect(button.getAttribute("aria-label")).toBe(
      "本次将通过 @ 提及发送给 Coder（点击更改锁定目标）",
    );
    for (const label of ["发送消息给", "默认", "输入框中的 @Coder 将临时覆盖本条消息"])
      expect(screen.getByText(label)).toBeTruthy();
  },
);
