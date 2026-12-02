import type { QuestionAnswer, QuestionItem } from "./questions";

export type UiDialogMethod = "select" | "confirm" | "input" | "editor" | "questions";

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

export interface UiDialogAnswer {
  answers?: QuestionAnswer[];
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface UiDialogResponse extends UiDialogAnswer {
  requestId: string;
}
