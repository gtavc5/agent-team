import { afterEach, expect, it, vi } from "vitest";
import { extractImageFiles, installMacCtrlClipboard } from "../src/chat/clipboard";

const vscode = "Mozilla/5.0 (Macintosh) Code/1.140.0 Chrome/138.0 Electron/37.6.0";
let uninstall: (() => void) | undefined;
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "execCommand");
  document.body.replaceChildren();
});

function install(field: HTMLTextAreaElement | null, ua = "Chrome/138.0", addImages = vi.fn()) {
  uninstall = installMacCtrlClipboard(() => field, addImages, "MacIntel", ua);
  return addImages;
}
function field(value = "hello") {
  const el = document.body.appendChild(document.createElement("textarea"));
  el.value = value;
  return el;
}
function press(key: string, modifiers: KeyboardEventInit, target: Window | HTMLElement = window) {
  const event = new KeyboardEvent("keydown", {
    key,
    cancelable: true,
    bubbles: true,
    ...modifiers,
  });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

it("extracts only usable image files from a native paste", () => {
  const png = new File(["x"], "shot.png", { type: "image/png" });
  const items = [
    { kind: "string", type: "text/plain" },
    { kind: "file", type: "image/png", getAsFile: () => png },
    { kind: "file", type: "application/pdf", getAsFile: () => new File([], "doc.pdf") },
    { kind: "file", type: "image/png", getAsFile: () => null },
  ];
  expect(extractImageFiles({ items } as unknown as DataTransfer)).toEqual([png]);
  expect(extractImageFiles(null)).toEqual([]);
});

it("only installs clipboard shortcuts on Apple platforms", () => {
  expect(installMacCtrlClipboard(() => null, vi.fn(), "Linux x86_64")).toBeUndefined();
});

it.each([
  ["Chrome/138.0", { ctrlKey: true }],
  [vscode, { metaKey: true }],
] as const)("copies a selection before a child can swallow the shortcut in %s", (ua, key) => {
  const ta = field();
  ta.focus();
  ta.select();
  ta.addEventListener("keydown", (e) => e.stopPropagation());
  const exec = vi.fn(() => true);
  document.execCommand = exec;
  install(ta, ua);
  expect(press("c", key, ta)).toBe(true);
  expect(exec).toHaveBeenCalledExactlyOnceWith("copy");
  uninstall?.();
  expect(press("c", key, ta)).toBe(false);
});

it("leaves Cmd to normal browsers and does not hijack mixed modifiers or an empty selection", () => {
  const ta = field();
  ta.focus();
  ta.select();
  const exec = vi.fn(() => true);
  document.execCommand = exec;
  install(ta);
  for (const key of ["c", "x", "v", "a", "z"]) expect(press(key, { metaKey: true })).toBe(false);
  expect(press("c", { ctrlKey: true, metaKey: true })).toBe(false);
  ta.setSelectionRange(0, 0);
  expect(press("c", { ctrlKey: true })).toBe(false);
  expect(exec).not.toHaveBeenCalled();
});

it("selects all and routes undo/redo only to a focused editor outside IME composition", () => {
  const ta = field();
  const exec = vi.fn(() => true);
  document.execCommand = exec;
  install(ta, vscode);
  expect(press("z", { metaKey: true })).toBe(false);
  expect(press("a", { metaKey: true })).toBe(true);
  ta.focus();
  expect(press("a", { ctrlKey: true })).toBe(true);
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, 5]);
  expect(press("z", { metaKey: true, isComposing: true })).toBe(false);
  expect(press("z", { metaKey: true })).toBe(true);
  expect(press("Z", { metaKey: true, shiftKey: true })).toBe(true);
  expect(exec.mock.calls).toEqual([["selectAll"], ["undo"], ["redo"]]);
});

it("prefers native paste in the VS Code host", () => {
  const readText = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { readText } });
  const exec = vi.fn(() => true);
  document.execCommand = exec;
  const ta = field();
  install(ta, vscode);
  expect(press("v", { metaKey: true })).toBe(true);
  expect(document.activeElement).toBe(ta);
  expect(exec).toHaveBeenCalledExactlyOnceWith("paste");
  expect(readText).not.toHaveBeenCalled();
});

it("uses async paste in the fallback editor when the native paste is unavailable", async () => {
  vi.stubGlobal("navigator", { clipboard: undefined });
  const exec = vi.fn(() => false);
  document.execCommand = exec;
  const ta = field("");
  install(ta, vscode);
  expect(press("v", { ctrlKey: true })).toBe(false);
  vi.stubGlobal("navigator", { clipboard: { readText: vi.fn().mockResolvedValue("pasted") } });
  const onInput = vi.fn();
  ta.addEventListener("input", onInput);
  expect(press("v", { metaKey: true })).toBe(true);
  await vi.waitFor(() => expect(ta.value).toBe("pasted"));
  expect(onInput).toHaveBeenCalledOnce();
  expect(exec).toHaveBeenLastCalledWith("insertText", false, "pasted");
});

it("takes paste images as pending uploads instead of inserting clipboard text", async () => {
  const blob = new Blob(["img"], { type: "image/png" });
  const readText = vi.fn();
  vi.stubGlobal("navigator", {
    clipboard: {
      readText,
      read: () => Promise.resolve([{ types: ["image/png"], getType: () => Promise.resolve(blob) }]),
    },
  });
  document.execCommand = vi.fn(() => false);
  const ta = field("draft");
  const added = install(ta);
  expect(press("v", { ctrlKey: true })).toBe(true);
  await vi.waitFor(() => expect(added).toHaveBeenCalledOnce());
  const [file] = added.mock.calls[0][0] as File[];
  expect([file.name, file.type, file.size]).toEqual(["clipboard.png", "image/png", blob.size]);
  expect(readText).not.toHaveBeenCalled();
  expect(ta.value).toBe("draft");
});
