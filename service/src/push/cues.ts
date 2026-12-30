import { conclusionText, replyPreview } from "../../../shared/reply-preview";
import { isQuestionDialog, type UiDialogRequest } from "../../../shared/ui-dialog";
import type { Message, TurnInput } from "../workspace/types";
import type { Workspace } from "../workspace/workspace";
import type { PushNotice } from "./store";

// Capture a live conclusion at the terminal event; only the ensuing idle
// transition (or the last worker settling) may release it.
export class PushCues {
  private notified = new WeakSet<TurnInput>();
  private notifiedMessages = new WeakSet<Message>();
  private pending = new WeakMap<
    Workspace,
    { agentId: string; turn: TurnInput; reply: Message; ids: string[]; body: string }
  >();
  private failedOutages = new WeakSet<NonNullable<Workspace["leadOutage"]>>();

  constructor(
    private eligible: (w: Workspace) => boolean,
    private finalState: (w: Workspace, ids: string[]) => "none" | "busy" | "ready",
    private emit: (notice: PushNotice) => void,
    private projectName: (id: string) => string | undefined,
  ) {}

  private active(w: Workspace): boolean {
    return this.eligible(w) && !w.isArchived;
  }

  private send(w: Workspace, agentId: string, trigger: PushNotice["trigger"], body: string) {
    const project = w.projectLink && this.projectName(w.projectLink.projectId);
    const sender = w.agents.get(agentId)?.info.name ?? w.name;
    const scope = project || w.name;
    const title =
      scope === sender ? scope.slice(0, 80) : `${scope.slice(0, 80)} / ${sender.slice(0, 80)}`;
    this.emit({ wsId: w.id, title, trigger, body });
  }

  waiting(w: Workspace, dialog: UiDialogRequest) {
    if (!this.active(w) || !isQuestionDialog(dialog)) return;
    const question = dialog.questions?.[0]?.question || dialog.title;
    this.send(w, dialog.agentId, "yourTurn", replyPreview(question, "Question"));
  }

  failure(w: Workspace, agentId: string) {
    if (!this.active(w) || w.isRetryPending(agentId)) return;
    this.pending.delete(w);
    const outage = w.leadOutage;
    if (outage?.agentId === agentId) {
      if (outage.phase !== "held" || this.failedOutages.has(outage)) return;
      this.failedOutages.add(outage);
    }
    w.hasTerminalFailure = true;
    this.send(w, agentId, "failed", "Run failed");
  }

  terminal(w: Workspace, agentId: string, reply: Message, interrupted: boolean) {
    const input = w.agentInput(agentId);
    if (
      !this.active(w) ||
      interrupted ||
      w.isRetryPending(agentId) ||
      input?.stopped ||
      (w.leadOutage?.agentId === agentId && w.leadOutage.phase !== "held")
    )
      return;
    if (reply.status === "error") return this.failure(w, agentId);
    if (reply.status !== "done" || !input || input.recovery || w.aside) return;
    if (w.projectLink?.role === "worker" && !w.projectLink.unreported) return;
    const msg = w.findMessage(input.id);
    if (msg?.kind !== "user" || msg.localCommand || (msg.from && msg.from.role !== "worker"))
      return;
    this.conclusion(w, agentId, reply, !msg.from, [msg.id], input);
  }

  conclusion(
    w: Workspace,
    agentId: string,
    reply: Message,
    direct: boolean,
    ids: string[],
    turn = w.agentInput(agentId),
  ) {
    if (
      !turn ||
      turn.stopped ||
      !this.active(w) ||
      w.agentInput(agentId) !== turn ||
      !turn.replies.includes(reply.id) ||
      this.notified.has(turn) ||
      this.notifiedMessages.has(reply)
    )
      return;
    const text = conclusionText(reply);
    this.pending.delete(w);
    if (!text) return;
    this.pending.set(w, {
      agentId,
      turn,
      reply,
      ids: direct ? [] : ids,
      body: replyPreview(text),
    });
  }

  flush(w: Workspace) {
    const pending = this.pending.get(w);
    if (!pending) return;
    const { agentId, turn, reply, ids, body } = pending;
    if (
      !this.active(w) ||
      w.agentInput(agentId) !== turn ||
      turn.stopped ||
      this.notified.has(turn) ||
      this.notifiedMessages.has(reply)
    ) {
      this.pending.delete(w);
      return;
    }
    if (!w.settledForReply) return;
    const state = w.projectLink?.role === "lead" ? this.finalState(w, ids) : "ready";
    if (state === "busy") return;
    this.pending.delete(w);
    if (state === "ready") {
      this.notified.add(turn);
      this.notifiedMessages.add(reply);
      this.send(w, agentId, "reply", body);
    }
  }
}
