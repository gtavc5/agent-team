import { afterEach, expect, it, vi } from "vitest";
import { installMacTextKeys } from "../src/chat/textKeys";

const vscode = "Mozilla/5.0 Code/1.140.0 Electron/37.6.0";
let uninstall: (() => void) | undefined;
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "execCommand");
  document.body.replaceChildren();
});

// jsdom has no Selection.modify: record the navigation commands sent to the browser.
function editor() {
  const modify = vi.fn();
  const exec = vi.fn(() => true);
  vi.stubGlobal("getSelection", () => ({ modify }));
  document.execCommand = exec;
  const ta = document.body.appendChild(document.createElement("textarea"));
  ta.value = "one two\nthree";
  ta.focus();
  uninstall = installMacTextKeys("MacIntel", vscode);
  return { ta, modify, exec };
}

function press(key: string, modifiers: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", {
    key,
    cancelable: true,
    bubbles: true,
    ...modifiers,
  });
  document.activeElement!.dispatchEvent(event);
  return event.defaultPrevented;
}

it("moves or extends the caret only in the macOS VS Code editor, not during IME composition", () => {
  expect(installMacTextKeys("MacIntel", "Chrome/138.0")).toBeUndefined();
  expect(installMacTextKeys("Win32", vscode)).toBeUndefined();
  const { ta, modify } = editor();
  expect(press("ArrowLeft", { metaKey: true })).toBe(true);
  expect(press("ArrowDown", { metaKey: true, shiftKey: true })).toBe(true);
  expect(press("ArrowRight", { altKey: true })).toBe(true);
  expect(press("ArrowDown", { altKey: true, shiftKey: true })).toBe(true);
  expect(press("ArrowLeft", { metaKey: true, isComposing: true })).toBe(false);
  expect(press("ArrowLeft", { metaKey: true, altKey: true })).toBe(false);
  ta.blur();
  expect(press("ArrowLeft", { metaKey: true })).toBe(false);
  expect(modify.mock.calls).toEqual([
    ["move", "backward", "lineboundary"],
    ["extend", "forward", "documentboundary"],
    ["move", "forward", "word"],
    ["extend", "forward", "character"],
    ["extend", "forward", "paragraphboundary"],
  ]);
});

it("deletes by line or word at a caret but does not expand an existing selection", () => {
  const { ta, modify, exec } = editor();
  ta.setSelectionRange(5, 5);
  expect(press("Backspace", { metaKey: true })).toBe(true);
  expect(press("Delete", { altKey: true })).toBe(true);
  ta.setSelectionRange(0, 3);
  expect(press("Backspace", { altKey: true })).toBe(true);
  expect(press("Backspace", { metaKey: true, shiftKey: true })).toBe(false);
  expect(modify.mock.calls).toEqual([
    ["extend", "backward", "lineboundary"],
    ["extend", "forward", "word"],
  ]);
  expect(exec.mock.calls).toEqual([["delete"], ["forwardDelete"], ["delete"]]);
});
