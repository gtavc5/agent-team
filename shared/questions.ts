export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionItem {
  id: string;
  question: string;
  options: QuestionOption[];
  multiSelect?: boolean;
  isOther?: boolean;
  isSecret?: boolean;
}

export interface QuestionAnswer {
  id: string;
  selected: string[];
  other?: string;
}

export function allowsOtherOption(q: Pick<QuestionItem, "options" | "isOther">): boolean {
  return !q.options.length || q.isOther !== false;
}

export function validQuestionAnswers(
  questions: QuestionItem[],
  answers: QuestionAnswer[],
): boolean {
  if (answers.length !== questions.length) return false;
  return questions.every((q, i) => {
    const a = answers[i];
    if (!a || a.id !== q.id || !Array.isArray(a.selected)) return false;
    if (
      a.other !== undefined &&
      (!allowsOtherOption(q) ||
        typeof a.other !== "string" ||
        !a.other.trim() ||
        a.other.length > 4096)
    )
      return false;
    const count = a.selected.length + Number(a.other !== undefined);
    return (
      count > 0 &&
      (q.multiSelect || count === 1) &&
      new Set(a.selected).size === a.selected.length &&
      a.selected.every((label) => q.options.some((o) => o.label === label))
    );
  });
}
