import { afterEach, expect, it } from "vitest";
import type { UiDialogRequest } from "../src/domain/client";
import { ClientStore } from "../src/state/clientStore";
import {
  clearQuestionDraft,
  loadQuestionDraft,
  reconcileQuestionDrafts,
  saveQuestionDraft,
} from "../src/state/questionDrafts";
import { uiDialogKey } from "../src/state/uiDialogs";
import { initFrame } from "./fakeSocket";

const owner = { workspaceId: "chat", agentId: "a", processGeneration: 1 };
const dialog: UiDialogRequest = {
  ...owner,
  requestId: "choice",
  method: "questions",
  title: "Pick one",
  questions: [{ id: "q", question: "Which target?", options: [{ label: "Beta" }] }],
  timeoutMs: 60_000,
  createdAt: 1,
  expiresAt: 60_001,
};
const draft = [{ id: "q", selected: ["Beta"] }];
function createStore() {
  return new ClientStore({
    onReconcileQuestionDrafts: reconcileQuestionDrafts,
    onClearQuestionDraft: clearQuestionDraft,
    onLoadQuestionDraft: loadQuestionDraft,
  });
}
afterEach(() => sessionStorage.clear());

it("keeps one draft through timeout, late rejection and reconnect until dismissed", () => {
  const store = createStore();
  const identity = { ...owner, requestId: dialog.requestId };
  store.applyFrame({ type: "ui_dialog_request", dialog });
  saveQuestionDraft(dialog, draft);
  store.updateDialog(dialog, { answeredEpoch: 1 });
  store.applyFrame({ type: "ui_dialog_resolved", ...identity, reason: "timed_out" });
  expect(loadQuestionDraft(dialog)).toEqual(draft);
  store.applyFrame({ type: "ui_dialog_rejected", ...identity, expired: true, reason: "Too late" });
  store.applyFrame(initFrame([]), 2);
  expect(store.getState().pendingDialogs).toEqual([]);
  expect(store.getState().expiredDialogs).toMatchObject([
    { title: dialog.title, draft, reason: "Too late" },
  ]);
  expect(loadQuestionDraft(dialog)).toEqual(draft);
  store.dismissExpiredDialog(uiDialogKey(dialog));
  expect(store.getState().expiredDialogs).toEqual([]);
  expect(loadQuestionDraft(dialog)[0].selected).toEqual([]);
  store.dispose();
});

it("evicts stopped drafts from both the recovery list and tab storage", () => {
  const store = createStore();
  for (let i = 0; i < 6; i++) {
    const requestId = String(i);
    const d = { ...dialog, requestId };
    saveQuestionDraft(d, draft);
    store.applyFrame({ type: "ui_dialog_request", dialog: d });
    store.applyFrame({ type: "ui_dialog_resolved", ...owner, requestId, reason: "stopped" });
  }
  expect(store.getState().expiredDialogs).toHaveLength(5);
  expect(loadQuestionDraft({ ...dialog, requestId: "0" })[0].selected).toEqual([]);
  expect(loadQuestionDraft({ ...dialog, requestId: "1" })).toEqual(draft);
  store.dispose();
});

it.each(["input", "editor"] as const)(
  "preserves %s text after an expired rejection when the dialog disappears",
  (method) => {
    const store = createStore();
    const identity = { ...owner, requestId: method };
    const d = { ...dialog, ...identity, method, questions: undefined };
    store.applyFrame({ type: "ui_dialog_request", dialog: d });
    store.updateDialog(d, { draft: "  keep this", answeredEpoch: 1 });
    store.applyFrame({ type: "ui_dialog_rejected", ...identity, expired: true, reason: "Expired" });
    expect(store.getState().pendingDialogs[0]).toMatchObject({
      expired: true,
      draft: "  keep this",
    });
    if (method === "input")
      store.applyFrame({ type: "ui_dialog_resolved", ...identity, reason: "not_found" });
    else store.applyFrame(initFrame([]), 2);
    expect(store.getState().expiredDialogs).toMatchObject([
      { textDraft: "  keep this", reason: "Expired" },
    ]);
    store.dispose();
  },
);
