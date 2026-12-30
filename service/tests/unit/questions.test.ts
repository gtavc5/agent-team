import type { RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { PiExtensionUi } from "../../src/session/pi-extension-ui";
import { piFrames } from "../snap/pi-wire";

const owner = { workspaceId: "chat", agentId: "a", processGeneration: 1 };

it("closes the recorded Pi prompt on stop and rejects system proxy responses", () => {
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
  ui.cancelAll();
  expect(sendResponse).toHaveBeenCalledExactlyOnceWith({
    type: "extension_ui_response",
    id,
    cancelled: true,
  });
  expect(onDialogResolved).toHaveBeenCalledWith(
    expect.objectContaining({ cancelled: true, reason: "stopped" }),
  );
});
