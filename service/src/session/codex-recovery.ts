import { createHash } from "node:crypto";
import { z } from "zod";
import { classifyNetworkFailure } from "../project/network-failure";
import type {
  AppServerClient,
  CodexTurn,
  ThreadItem,
  ThreadTokenUsage,
  UserInput,
} from "./codex-rpc";
import type { CodexRecoveryProof, PromptEnvelope, SendReceipt } from "./types";

type RecoveryAttempt = {
  outageId: string;
  inputId: string;
  textHash: string | null;
  userItemId?: string;
  acknowledgedTurnId?: string;
};

const codexRecoveryProof = z.strictObject({
  outageId: z.string().min(1),
  inputId: z.string().min(1),
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  userItem: z.strictObject({ id: z.string().min(1), textHash: z.hash("sha256") }).nullable(),
});

export const RECOVERY_REJECTED: SendReceipt = {
  disposition: "rejected",
  error: "Codex recovery was not sent: cannot safely continue the exact previous failed batch.",
};

function recoveryTextHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function matchesRecoveryUserItem(item: ThreadItem, inputId: string, textHash: string): boolean {
  if (
    item.type !== "userMessage" ||
    item.clientId !== inputId ||
    !Array.isArray(item.content) ||
    item.content.length !== 1
  )
    return false;
  const text = item.content[0] as UserInput | null;
  return (
    text?.type === "text" &&
    typeof text.text === "string" &&
    recoveryTextHash(text.text) === textHash
  );
}

export type RecoveryTurnStart = {
  params: { clientUserMessageId?: string };
  acknowledge(response: { turn: CodexTurn }): void;
};

export class CodexRecovery {
  private recoveryAttempt: RecoveryAttempt | null = null;
  // Only settled proof survives process replacement, and reuse still requires a history read.
  private recoveryProof: CodexRecoveryProof | null = null;

  prepare(prompt: PromptEnvelope, compact: boolean, threadId: string | null) {
    const { text, panelContext } = prompt;
    // Paired manual input is a fresh human turn. Workspace supplies only
    // new panel context, so send both items as supplied without a proof gate.
    const recovery =
      panelContext === undefined &&
      prompt.trigger === "system" &&
      prompt.inputId === prompt.reportId
        ? prompt.recovery
        : undefined;
    const previous = recovery?.supersedes.length ? this.recoveryProof : null;
    let texts = panelContext === undefined ? [text] : [panelContext, text];
    if (recovery?.supersedes.length) {
      if (
        !previous ||
        previous.threadId !== threadId ||
        previous.outageId !== recovery.outageId ||
        recovery.supersedes.at(-1) !== previous.inputId ||
        typeof recovery.delta !== "string" ||
        compact
      ) {
        return null;
      }
      texts = recovery.delta ? [recovery.delta] : [];
    } else if (recovery?.delta !== undefined) return null;
    if (!previous) this.recoveryProof = null;
    return { recovery, previous, texts };
  }

  hasProof(proof: CodexRecoveryProof): boolean {
    return this.recoveryProof === proof;
  }

  discardProof(expected?: CodexRecoveryProof): void {
    if (!expected || this.hasProof(expected)) this.recoveryProof = null;
  }

  discardAttempt(): void {
    this.recoveryAttempt = null;
  }

  beginAttempt(outageId: string, inputId: string, text: string | undefined): RecoveryTurnStart {
    const attempt: RecoveryAttempt = {
      outageId,
      inputId,
      textHash: text === undefined ? null : recoveryTextHash(text),
    };
    this.recoveryAttempt = attempt;
    return {
      params: attempt.textHash === null ? {} : { clientUserMessageId: inputId },
      acknowledge: (response) => {
        if (this.recoveryAttempt === attempt && response.turn.status === "inProgress")
          attempt.acknowledgedTurnId = response.turn.id;
      },
    };
  }

  settleFailedTurn(turn: CodexTurn, threadId: string | null, canProve: boolean): void {
    const recovery = this.recoveryAttempt;
    this.recoveryAttempt = null;
    if (
      recovery &&
      threadId &&
      canProve &&
      turn.id === recovery.acknowledgedTurnId &&
      (recovery.textHash === null || recovery.userItemId) &&
      turn.error &&
      classifyNetworkFailure({
        backend: "codex",
        codexErrorInfo: turn.error.codexErrorInfo,
        errorMessage: turn.error.message,
      }) === "transient"
    ) {
      this.recoveryProof = {
        outageId: recovery.outageId,
        inputId: recovery.inputId,
        threadId,
        turnId: turn.id,
        userItem:
          recovery.textHash && recovery.userItemId
            ? { id: recovery.userItemId, textHash: recovery.textHash }
            : null,
      };
    }
  }

  observe(
    method: string,
    params: Record<string, unknown>,
    root: boolean,
    item: ThreadItem | undefined,
    turnStarted: boolean,
    activeTurnId: string | null,
  ): void {
    const attempt = this.recoveryAttempt;
    if (!attempt && !this.recoveryProof) return;
    if (method === "turn/started") {
      this.recoveryProof = null;
      if (!root || turnStarted) this.recoveryAttempt = null;
      return;
    }
    if (
      root &&
      attempt &&
      attempt.textHash !== null &&
      activeTurnId !== null &&
      params.turnId === activeTurnId &&
      item &&
      matchesRecoveryUserItem(item, attempt.inputId, attempt.textHash) &&
      (!attempt.userItemId || attempt.userItemId === item.id)
    ) {
      attempt.userItemId = item.id;
      return;
    }
    const status = params.status as { type?: unknown } | undefined;
    if (method === "thread/status/changed" && root && status?.type === "active") {
      this.recoveryProof = null;
    }
    const usage = params.tokenUsage as ThreadTokenUsage | undefined;
    if (
      method.startsWith("item/") ||
      method.startsWith("rawResponseItem/") ||
      method === "turn/plan/updated" ||
      method === "turn/diff/updated" ||
      (method === "thread/tokenUsage/updated" &&
        (usage?.last?.outputTokens !== 0 || usage?.last?.reasoningOutputTokens !== 0))
    ) {
      this.recoveryAttempt = null;
      this.recoveryProof = null;
    }
  }

  async isLastFailed(
    client: Pick<AppServerClient, "request">,
    proof: CodexRecoveryProof,
  ): Promise<boolean> {
    const page = await client.request<{
      data: Array<CodexTurn & { items: ThreadItem[]; itemsView: string }>;
    }>("thread/turns/list", { threadId: proof.threadId, limit: 1, itemsView: "full" });
    if (!Array.isArray(page?.data) || page.data.length !== 1) return false;
    const [last] = page.data;
    if (
      last?.id !== proof.turnId ||
      last.status !== "failed" ||
      last.itemsView !== "full" ||
      !Array.isArray(last.items)
    )
      return false;
    if (!proof.userItem) return last.items.length === 0;
    const [item] = last.items;
    return (
      last.items.length === 1 &&
      item?.id === proof.userItem.id &&
      matchesRecoveryUserItem(item, proof.inputId, proof.userItem.textHash)
    );
  }

  snapshot(): CodexRecoveryProof | undefined {
    return this.recoveryProof ? structuredClone(this.recoveryProof) : undefined;
  }

  restore(saved: unknown, threadId: string | null): void {
    const proof = codexRecoveryProof.safeParse(saved);
    if (proof.success && proof.data.threadId === threadId) this.recoveryProof = proof.data;
  }
}
