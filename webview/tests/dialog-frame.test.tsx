import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DialogFrame } from "../src/workspace/DialogFrame";
import { UiDialogModal } from "../src/workspace/UiDialogModal";
import { selectUiDialogs, uiDialogKey } from "../src/state/uiDialogs";
import type { UiDialogRequest } from "../src/domain/client";

const makeDialog = (requestId: string, workspaceId = "w", createdAt = 1): UiDialogRequest => ({
  requestId,
  workspaceId,
  agentId: "a",
  processGeneration: 1,
  method: "input",
  title: "Pi prompt",
  createdAt,
  timeoutMs: 60_000,
  expiresAt: Date.now() + 60_000,
});

it("selects the earliest request per scope and counts distinct other sessions", () => {
  const current = makeDialog("b"),
    tied = makeDialog("a");
  const other = makeDialog("c", "x", 0),
    sameOther = makeDialog("e", "x"),
    later = makeDialog("d", "y", 3);
  expect(selectUiDialogs([later, current, tied, other, sameOther], "w")).toEqual({
    currentDialog: tied,
    otherDialogs: [other, sameOther, later],
    otherDialogCount: 2,
  });
  expect(uiDialogKey(tied)).not.toBe(uiDialogKey({ ...tied, processGeneration: 2 }));
});

it("routes Escape only to the blocking Pi dialog and ignores overlay and IME dismissal", () => {
  const onClose = vi.fn();
  const onRespond = vi.fn(() => true);
  const dialog = makeDialog("r");
  const underlying = (
    <DialogFrame title="App dialog" onClose={onClose}>
      <button>Continue</button>
    </DialogFrame>
  );
  const view = render(
    <>
      {underlying}
      <UiDialogModal onDraftChange={vi.fn()} dialog={dialog} onRespond={onRespond} />
    </>,
  );
  const modal = screen.getByRole("dialog", { name: "Pi prompt" });
  expect(modal.getAttribute("aria-modal")).toBe("true");
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Response" }));
  fireEvent.click(modal.parentElement!);
  fireEvent.keyDown(document.activeElement!, { key: "Escape", isComposing: true });
  expect(onRespond).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(onRespond).toHaveBeenCalledExactlyOnceWith(dialog, { cancelled: true });
  expect(onClose).not.toHaveBeenCalled();
  view.rerender(<>{underlying}</>);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Continue" }));
});

it("does not focus or dismiss a suspended frame until it resumes", () => {
  const close = vi.fn();
  const frame = (suspended: boolean) => (
    <DialogFrame title="Setup" onClose={close} suspended={suspended}>
      <input aria-label="Name" data-dialog-focus />
    </DialogFrame>
  );
  const view = render(frame(true));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
  view.rerender(frame(false));
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name" }));
  fireEvent.click(screen.getByRole("dialog", { name: "Setup" }).parentElement!);
  expect(close).toHaveBeenCalledTimes(1);
});

it("restores a multi-question draft on remount, submits structured answers and distinguishes Stop from Cancel", () => {
  const dialog: UiDialogRequest = {
    ...makeDialog("form"),
    method: "questions",
    questions: [
      { id: "one", question: "Choose one", options: [{ label: "Alpha" }, { label: "Beta" }] },
      {
        id: "two",
        question: "Choose several",
        multiSelect: true,
        isOther: true,
        options: [{ label: "Gamma" }, { label: "Delta" }],
      },
    ],
  };
  const respond = vi.fn(() => false),
    stop = vi.fn();
  const modal = (
    <UiDialogModal onDraftChange={vi.fn()} dialog={dialog} onRespond={respond} onStop={stop} />
  );
  const first = render(modal);
  fireEvent.click(screen.getByLabelText("Beta"));
  const twoGroup = within(screen.getByRole("group", { name: "Choose several" }));
  fireEvent.click(twoGroup.getByLabelText("Gamma"));
  fireEvent.click(twoGroup.getByLabelText("Delta"));
  fireEvent.click(twoGroup.getByLabelText("Other"));
  fireEvent.change(twoGroup.getByLabelText("Other response"), { target: { value: "Another" } });
  first.unmount();
  const restored = render(modal);
  fireEvent.click(screen.getByText("Stop turn"));
  expect(stop).toHaveBeenCalledOnce();
  expect(respond).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Cancel"));
  expect(respond).toHaveBeenLastCalledWith(dialog, { cancelled: true });
  fireEvent.click(screen.getByText("Submit"));
  expect(respond).toHaveBeenLastCalledWith(dialog, {
    answers: [
      { id: "one", selected: ["Beta"] },
      { id: "two", selected: ["Gamma", "Delta"], other: "Another" },
    ],
  });
  restored.rerender(
    <UiDialogModal
      onDraftChange={vi.fn()}
      dialog={{ ...dialog, expired: true }}
      onRespond={respond}
      onStop={stop}
    />,
  );
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Submit" }).disabled).toBe(true);
  expect(screen.getByLabelText<HTMLInputElement>("Beta").matches(":disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Copy draft" })).toBeTruthy();
});

it("renders Other by default on optioned questions, submits it, and hides Other when isOther is false", () => {
  const dialog: UiDialogRequest = {
    ...makeDialog("default-other"),
    method: "questions",
    questions: [
      { id: "default", question: "Default other", options: [{ label: "Yes" }, { label: "No" }] },
      {
        id: "locked",
        question: "Closed choice",
        isOther: false,
        options: [{ label: "Proceed" }, { label: "Abort" }],
      },
    ],
  };
  const respond = vi.fn(() => true);
  render(
    <UiDialogModal onDraftChange={vi.fn()} dialog={dialog} onRespond={respond} onStop={vi.fn()} />,
  );

  const defaultGroup = within(screen.getByRole("group", { name: "Default other" }));
  const lockedGroup = within(screen.getByRole("group", { name: "Closed choice" }));

  expect(defaultGroup.getByLabelText("Other")).toBeTruthy();
  expect(lockedGroup.queryByLabelText("Other")).toBeNull();

  fireEvent.click(defaultGroup.getByLabelText("Other"));
  fireEvent.change(defaultGroup.getByLabelText("Other response"), {
    target: { value: "Custom choice" },
  });
  fireEvent.click(lockedGroup.getByLabelText("Proceed"));
  fireEvent.click(screen.getByText("Submit"));

  expect(respond).toHaveBeenCalledExactlyOnceWith(dialog, {
    answers: [
      { id: "default", selected: [], other: "Custom choice" },
      { id: "locked", selected: ["Proceed"] },
    ],
  });
});
