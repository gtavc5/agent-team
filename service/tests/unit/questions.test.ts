import type { RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { PiExtensionUi } from "../../src/session/pi-extension-ui";
import { QuestionDialogs } from "../../src/session/questions";
import { piFrames } from "../snap/pi-wire";

const owner = { workspaceId: "chat", agentId: "a", processGeneration: 1 };
afterEach(() => vi.restoreAllMocks());

it("refuses a proxy answer and times out a direct answer at the deadline", async () => {
  const emit = vi.fn();
  const dialogs = new QuestionDialogs(() => owner, emit);
  const pending = dialogs.ask(
    [{ id: "q", question: "Proceed?", options: [{ label: "Yes" }] }],
    new AbortController().signal,
  );
  const [dialog] = dialogs.requests;
  const { requestId } = dialog;
  const answer = { requestId, answers: [{ id: "q", selected: ["Yes"] }] };
  expect(dialogs.respond(requestId, answer, "lead")).toBe("forbidden");
  expect(dialogs.requests).toEqual([dialog]);
  vi.spyOn(Date, "now").mockReturnValue(dialog.expiresAt);
  expect(dialogs.respond(requestId, answer, "user")).toBe("expired");
  expect(JSON.parse(await pending)).toMatchObject({ status: "timed_out" });
  expect(emit).toHaveBeenLastCalledWith("ui_dialog_resolved", dialog, "timed_out");
});

it("does not reject a cancellation as a late answer", async () => {
  const dialogs = new QuestionDialogs(() => owner, vi.fn());
  const pending = dialogs.ask(
    [{ id: "q", question: "Why?", options: [] }],
    new AbortController().signal,
  );
  const [{ requestId, expiresAt }] = dialogs.requests;
  vi.spyOn(Date, "now").mockReturnValue(expiresAt);
  expect(dialogs.respond(requestId, { requestId, cancelled: true })).toBe("accepted");
  expect(JSON.parse(await pending)).toMatchObject({ status: "timed_out" });
});

it.each(["timed_out", "stopped", "cancel"])("closes the Pi prompt on %s", (action) => {
  const reason = action === "stopped" ? "stopped" : "timed_out";
  const sendResponse = vi.fn();
  const onDialogResolved = vi.fn();
  const ui = new PiExtensionUi({
    identity: () => owner,
    sendResponse,
    onDialogResolved,
    onDialogRequest() {},
    onExtensionUi() {},
  });
  const dialog = piFrames("extension-ui-dialog").find(
    (f) => f.type === "extension_ui_request" && f.method === "confirm",
  ) as RpcExtensionUIRequest;
  ui.handle(dialog);
  const { id } = dialog;
  const response = { requestId: id, confirmed: true };
  expect(ui.respond(id, response, "system")).toBe("forbidden");
  if (reason === "stopped") ui.cancelAll();
  else {
    vi.spyOn(Date, "now").mockReturnValue(ui.requests[0].expiresAt);
    if (action === "cancel")
      expect(ui.respond(id, { requestId: id, cancelled: true })).toBe("accepted");
    else expect(ui.respond(id, response)).toBe("expired");
  }
  expect(sendResponse).toHaveBeenCalledExactlyOnceWith({
    type: "extension_ui_response",
    id,
    cancelled: true,
  });
  expect(onDialogResolved).toHaveBeenCalledWith(
    expect.objectContaining({ cancelled: true, reason }),
  );
});
