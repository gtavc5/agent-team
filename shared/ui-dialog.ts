import type { QuestionAnswer, QuestionItem } from "./questions";

export type UiDialogMethod = "select" | "confirm" | "input" | "editor" | "questions";

export type UiDialogResolveReason =
  "answered" | "cancelled" | "timed_out" | "stopped" | "not_found";

export type UiDialogActor = "user";
export type UiDialogResult = "accepted" | "invalid" | "not_found" | "expired" | "forbidden";

export interface UiDialogRequest {
  requestId: string;
  workspaceId: string;
  agentId: string;
  processGeneration: number;
  method: UiDialogMethod;
  title: string;
  questions?: QuestionItem[];
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeoutMs: number;
  createdAt: number;
  expiresAt: number;
}

export function isQuestionDialog(dialog: UiDialogRequest) {
  return dialog.method === "questions";
}

export interface UiDialogAnswer {
  answers?: QuestionAnswer[];
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface UiDialogResponse extends UiDialogAnswer {
  requestId: string;
}
