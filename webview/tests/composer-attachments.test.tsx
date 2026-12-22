import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { MessageItem } from "../src/chat/messages";
import { ComposerDraftStore, mainDraftTarget } from "../src/composer/draftStore";
import { ServerClient } from "../src/state/serverClient";
import { message } from "./helpers/fixtures";

it("keeps file choices and text edits with the draft that started them", () => {
  const client = new ServerClient({ mode: "replay" });
  const selectedWsId = { current: "first" };
  const context = (workspaceId: string) => ({
    workspaceId,
    selectedWsId,
    hasComposer: true,
    sealed: false,
    sendMessage: client.sendMessage,
    cancelQueued: client.cancelQueued,
    showError: client.showError,
    setNotice: () => {},
    dismissSuggestions: () => {},
  });
  const draft = new ComposerDraftStore(context("first"));
  const original = draft.getSnapshot().target!;
  draft.recordTextEdit(original, "First note");

  selectedWsId.current = "second";
  draft.syncContext(context("second"));
  draft.presentActiveDraft();
  const second = mainDraftTarget("second");
  draft.recordTextEdit(second, "Second note");
  draft.appendFiles(original, [new File(["audio"], "voice.m4a", { type: "audio/mp4" })]);
  draft.appendFiles(second, [new File(["log"], "diagnostic.txt", { type: "text/plain" })]);
  expect(draft.getSnapshot().attachments.map((entry) => entry.file?.name)).toEqual([
    "diagnostic.txt",
  ]);

  selectedWsId.current = "first";
  draft.syncContext(context("first"));
  draft.presentActiveDraft();
  expect(draft.getSnapshot().attachments.map((entry) => entry.file?.name)).toEqual(["voice.m4a"]);
  expect(draft.getSnapshot().text).toBe("First note");
});

it("renders files separately from ordinary message text", () => {
  const file = { name: "诊断 @Reader report.txt", url: "uploads/file-123.txt" };
  render(
    <MessageItem
      msg={message("file", { kind: "user", content: "Read this", files: [file] })}
      agents={[]}
    />,
  );
  expect(screen.getByText("Read this")).toBeTruthy();
  const link = screen.getByRole("link", { name: file.name });
  expect(link.getAttribute("download")).toBe(file.name);
  expect(link.getAttribute("href")).toContain(file.url);
});
