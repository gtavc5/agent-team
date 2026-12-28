import {
  allowsOtherOption,
  type QuestionAnswer,
  type QuestionItem,
} from "../../../shared/questions";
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
export function hasQuestionDraftContent(draft: readonly QuestionAnswer[] | undefined): boolean {
  return Boolean(
    draft?.some(
      (a) => a.selected.length > 0 || (a.other !== undefined && a.other.trim().length > 0),
    ),
  );
}
export function formatQuestionDraft(
  questions: readonly QuestionItem[] | undefined,
  draft: readonly QuestionAnswer[] | undefined,
): string {
  if (!draft?.length) return "";
  return draft
    .map((answer) => {
      const prompt = questions?.find((q) => q.id === answer.id)?.question ?? answer.id;
      const parts = [...answer.selected];
      if (answer.other?.trim()) parts.push(answer.other);
      if (!parts.length) return "";
      return `${prompt}: ${parts.join(", ")}`;
    })
    .filter(Boolean)
    .join("\n");
}
export function expiredDraftText(
  questions: readonly QuestionItem[] | undefined,
  draft: readonly QuestionAnswer[] | undefined,
  textDraft: string | undefined,
): string {
  return formatQuestionDraft(questions, draft) || (textDraft?.trim() ? textDraft : "");
}
export function reconcileQuestionDrafts(
  dialogs: UiDialogRequest[],
  preserved: readonly UiDialogIdentity[] = [],
) {
  const live = new Set([...dialogs, ...preserved].map(key));
  try {
    for (const k of Object.keys(sessionStorage))
      if (k.startsWith(prefix) && !live.has(k)) sessionStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
}
