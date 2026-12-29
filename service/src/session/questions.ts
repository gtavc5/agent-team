import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PanelTool } from "./panel-tools";
import { validQuestionAnswers, type QuestionItem } from "../../../shared/questions";
import type {
  UiDialogRequest,
  UiDialogResolveReason,
  UiDialogResponder,
  UiDialogResponse,
  UiDialogResult,
} from "./types";
import type { UiOwner } from "../../../shared/extension-ui";

const label = z.string().trim().min(1).max(256);
const shape = {
  questions: z
    .array(
      z.object({
        id: label,
        question: z.string().trim().min(1).max(2048),
        options: z.array(z.object({ label, description: z.string().max(512).optional() })).max(32),
        multiSelect: z.boolean().optional(),
        isOther: z.boolean().optional(),
        isSecret: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(16),
};

export const DIRECT_QUESTION_TIMEOUT_MS = 300_000;
export const WORKER_QUESTION_TIMEOUT_MS = 60_000;

export function createQuestionTool(timeoutMs = DIRECT_QUESTION_TIMEOUT_MS): PanelTool {
  return {
    tier: "core",
    access: "write",
    name: "ask_questions",
    description:
      'Ask the user for decisions or authorization and wait for answers (questions may go unanswered; cancel or timeout gives no authorization—do not re-ask in a loop). Use unique question IDs and option labels; empty options allow a typed answer. Optioned questions automatically include an "Other" free-text choice unless isOther is false, so do not add a manual "Other" option.',
    shape,
    subagentRefusal: "Only the owning session may ask the user.",
    handler: (args, signal, _callId, dialogs) => {
      if (!dialogs || !signal) throw Error("Questions unavailable");
      return dialogs.ask(args.questions as QuestionItem[], signal, timeoutMs);
    },
  };
}

export const questionTool: PanelTool = createQuestionTool();
export const workerQuestionTool: PanelTool = createQuestionTool(WORKER_QUESTION_TIMEOUT_MS);

export class QuestionDialogs {
  private readonly pending = new Map<
    string,
    {
      request: UiDialogRequest;
      finish: (status: UiDialogResolveReason, answers?: UiDialogResponse["answers"]) => void;
    }
  >();

  constructor(
    private readonly owner: () => UiOwner | undefined,
    private readonly emit: (
      event: "ui_dialog_request" | "ui_dialog_resolved",
      dialog: UiDialogRequest,
      reason?: UiDialogResolveReason,
    ) => void,
    private readonly maxTimeoutMs?: () => number | undefined,
  ) {}

  get requests() {
    return [...this.pending.values()].map((p) => p.request);
  }

  async ask(
    questions: QuestionItem[],
    signal: AbortSignal,
    timeoutMs = DIRECT_QUESTION_TIMEOUT_MS,
  ): Promise<string> {
    signal.throwIfAborted();
    if (
      new Set(questions.map((q) => q.id)).size !== questions.length ||
      questions.some((q) => new Set(q.options.map((o) => o.label)).size !== q.options.length)
    )
      throw Error("Question IDs and option labels must be unique");
    const owner = this.owner();
    if (!owner) throw Error("No active turn for this question");
    const cap = this.maxTimeoutMs?.();
    const effectiveTimeoutMs = cap === undefined ? timeoutMs : Math.min(timeoutMs, cap);
    const createdAt = Date.now(),
      requestId = randomUUID();
    const request: UiDialogRequest = {
      ...owner,
      requestId,
      method: "questions",
      title: "Questions",
      questions,
      timeoutMs: effectiveTimeoutMs,
      createdAt,
      expiresAt: createdAt + effectiveTimeoutMs,
    };
    return new Promise((resolve) => {
      const finish = (status: UiDialogResolveReason, answers?: UiDialogResponse["answers"]) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        this.emit("ui_dialog_resolved", request, status);
        resolve(
          JSON.stringify(
            answers ? { status, answers } : { status, message: "No answer obtained." },
          ),
        );
      };
      const stop = () => finish("stopped");
      const timer = setTimeout(() => finish("timed_out"), effectiveTimeoutMs).unref();
      this.pending.set(requestId, { request, finish });
      signal.addEventListener("abort", stop, { once: true });
      this.emit("ui_dialog_request", request);
    });
  }

  respond(id: string, answer: UiDialogResponse, actor: UiDialogResponder = "user"): UiDialogResult {
    if (actor !== "user") return "forbidden";
    const p = this.pending.get(id);
    if (!p) return "not_found";
    if (Date.now() >= p.request.expiresAt) {
      p.finish("timed_out");
      return answer.cancelled ? "accepted" : "expired";
    }
    if (answer.cancelled) {
      p.finish("cancelled");
      return "accepted";
    }
    if (
      Array.isArray(answer.answers) &&
      validQuestionAnswers(p.request.questions!, answer.answers)
    ) {
      p.finish(
        "answered",
        answer.answers.map(({ id, selected, other }) => ({ id, selected, other })),
      );
      return "accepted";
    }
    return "invalid";
  }

  stop() {
    for (const p of this.pending.values()) p.finish("stopped");
  }
}
