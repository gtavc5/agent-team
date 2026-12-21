import { allowsOtherOption, type QuestionAnswer } from "../../../shared/questions";
import type { UiDialogRequest } from "../../../shared/ui-dialog";
import type { UiDialogIdentity } from "../../../shared/workspace-types";
import { uiDialogKey } from "./uiDialogs";

const prefix = "yaat.question.";
const key = (dialog: UiDialogIdentity) => prefix + uiDialogKey(dialog);

export function loadQuestionDraft(dialog: UiDialogRequest): QuestionAnswer[] {
  let saved: unknown;
  try {
    saved = JSON.parse(sessionStorage.getItem(key(dialog)) ?? "null");
  } catch {
    /* storage unavailable */
  }
  return (dialog.questions ?? []).map((q, i) => {
    const a: unknown = Array.isArray(saved) ? saved[i] : null;
    if (
      typeof a === "object" &&
      a !== null &&
      "id" in a &&
      a.id === q.id &&
      "selected" in a &&
      Array.isArray(a.selected) &&
      a.selected.every((s: unknown) => q.options.some((o) => o.label === s)) &&
      (!("other" in a) || (allowsOtherOption(q) && typeof a.other === "string"))
    )
      return a as QuestionAnswer;
    return { id: q.id, selected: [] };
  });
}

export function saveQuestionDraft(dialog: UiDialogRequest, answers: QuestionAnswer[]) {
  try {
    sessionStorage.setItem(key(dialog), JSON.stringify(answers));
  } catch {
    /* in-memory editing still works */
  }
}
export function clearQuestionDraft(dialog: UiDialogIdentity) {
  try {
    sessionStorage.removeItem(key(dialog));
  } catch {
    /* storage unavailable */
  }
}
export function reconcileQuestionDrafts(dialogs: UiDialogRequest[]) {
  const live = new Set(dialogs.map(key));
  try {
    for (const k of Object.keys(sessionStorage))
      if (k.startsWith(prefix) && !live.has(k)) sessionStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
}
