import {
  hasAssistantTurnEvidence,
  isForkableAnchorReply,
  isInterruptedMessage,
  type AsideForkOrigin,
} from "../../../shared/aside";
import { sameLogicalModel } from "../../../shared/models";
import { createPiBranchedSession, entriesStrict, resolvePiForkLeaf } from "../session/pi-storage";
import { resolveInstanceDir, yaatLayout } from "../storage/layout";
import { isContextClearedMessage, type AgentEntry, type AgentInfo, type Message } from "./types";

export interface ForkSourceWorkspace {
  readonly id: string;
  readonly cwd: string;
  readonly isArchived: boolean;
  readonly agents: ReadonlyMap<string, AgentEntry>;
  readonly messages: readonly Message[];
  isAgentBusyForFork(agentId: string): boolean;
}

export interface PreparedPiFork {
  readonly author: AgentInfo;
  readonly origin: AsideForkOrigin;
  readonly leafId: string;
  readonly allowWarmFork: boolean;
  branch(
    baseDir: string,
    asideWorkspaceId: string,
    cwd?: string,
  ): { sessionId: string; sessionFile: string };
}

function fail(msg: string): never {
  throw new Error(msg);
}

// Validates that an anchored parent reply resolves to a valid Pi session leaf on disk
// and binds warm-fork eligibility before materializing a branched session file.
export function prepareWorkspacePiFork(
  parent: ForkSourceWorkspace,
  anchorMsg: Message,
  requestedModel: string,
): PreparedPiFork {
  if (parent.isArchived) fail("Fork aside requires an active parent workspace");
  if (anchorMsg.kind !== "agent" || !anchorMsg.agentId)
    fail("Fork aside requires an anchored agent reply; a user message cannot be forked");
  if (anchorMsg.status !== "done" || anchorMsg.localCommand || !hasAssistantTurnEvidence(anchorMsg))
    fail("Fork aside requires a completed agent reply");
  if (isInterruptedMessage(anchorMsg))
    fail("Fork aside requires a completed, uninterrupted agent reply");
  const entry = parent.agents.get(anchorMsg.agentId);
  if (!entry) fail("Fork aside author not found in the parent workspace");
  const state = entry.session.getState();
  if (state.config.backend !== "pi")
    fail("Fork aside requires the anchored reply's author to be a Pi agent");
  const trimmedModel = requestedModel.trim();
  if (!sameLogicalModel(trimmedModel, entry.info.model))
    fail(
      `Fork aside model ${trimmedModel} does not match the anchored reply author's model ${entry.info.model}`,
    );
  // A busy source can be read from disk, but must never seed an ACP warm fork.
  const busy = parent.isAgentBusyForFork(entry.info.id);
  if (!state.sessionId || !state.sessionFile)
    fail("Fork aside requires an active Pi session for the anchored reply author");

  const anchorIdx = parent.messages.findIndex((m) => m.id === anchorMsg.id);
  if (
    anchorIdx >= 0 &&
    parent.messages
      .slice(anchorIdx + 1)
      .some((m) => m.agentId === entry.info.id && isContextClearedMessage(m))
  ) {
    fail("Fork aside anchor reply is from before context was cleared");
  }

  let lastClearIdx = -1;
  for (let i = parent.messages.length - 1; i >= 0; i--) {
    const m = parent.messages[i];
    if (m.agentId === entry.info.id && isContextClearedMessage(m)) {
      lastClearIdx = i;
      break;
    }
  }
  const postClearMessages = parent.messages.slice(lastClearIdx + 1);
  const sessionTurns = postClearMessages.filter(
    (m) =>
      m.kind === "agent" &&
      m.agentId === entry.info.id &&
      m.status === "done" &&
      !m.localCommand &&
      hasAssistantTurnEvidence(m),
  );
  const turnPos = sessionTurns.findIndex((m) => m.id === anchorMsg.id);
  const nextTurnTimestamp =
    turnPos >= 0 && turnPos + 1 < sessionTurns.length
      ? sessionTurns[turnPos + 1].timestamp
      : undefined;
  const forkableReplies = sessionTurns.filter(isForkableAnchorReply);
  const isEmptyAnchor = anchorMsg.content.trim().length === 0;
  const sameTextReplies = forkableReplies.filter((m) =>
    isEmptyAnchor ? m.content.trim().length === 0 : m.content === anchorMsg.content,
  );
  const anchorOrdinal = sameTextReplies.findIndex((m) => m.id === anchorMsg.id);

  const native = { id: state.sessionId, file: state.sessionFile };
  let allEntries;
  try {
    allEntries = entriesStrict(native, parent.cwd, busy);
  } catch (error) {
    // Keep raw filesystem / JSONL path diagnostics server-side only.
    console.warn(`[aside] failed to read Pi session for ${parent.id}/${anchorMsg.id}:`, error);
    fail("Author's Pi session file is missing or unreadable");
  }
  let leafId: string;
  try {
    leafId = resolvePiForkLeaf(allEntries, anchorMsg, {
      nextTurnTimestamp,
      ...(anchorOrdinal >= 0 && {
        anchorOrdinal,
        totalMatchingReplies: sameTextReplies.length,
      }),
    });
  } catch (error) {
    fail(
      error instanceof Error
        ? error.message
        : "Fork aside anchor leaf is no longer valid in the author's Pi session",
    );
  }

  const allowWarmFork = !busy;
  const origin: AsideForkOrigin = {
    workspaceId: parent.id,
    agentId: entry.info.id,
    messageId: anchorMsg.id,
  };
  return {
    author: entry.info,
    origin,
    leafId,
    allowWarmFork,
    branch(baseDir: string, asideWorkspaceId: string, cwd = parent.cwd) {
      const layout = yaatLayout(resolveInstanceDir(baseDir, parent.cwd));
      try {
        const branched = createPiBranchedSession({
          source: { id: native.id, entries: allEntries, allowWarmFork },
          cwd,
          leafId,
          targetDir: layout.piSessionDir(asideWorkspaceId),
          instanceRoot: layout.root,
        });
        return { sessionId: branched.id, sessionFile: branched.file };
      } catch (error) {
        console.warn(
          `[aside] failed to create Pi branched session for ${asideWorkspaceId}:`,
          error,
        );
        throw new Error("Fork aside could not create branched Pi session");
      }
    },
  };
}
