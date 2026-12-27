import { agentPreview, userPreview } from "../../../shared/reply-preview";
import { transcriptTurns } from "../../../shared/turns";
import { parseQueryClauses } from "../../../shared/search-query";
import {
  summarizeHistoryPage,
  toWireEvent,
  toWireStreamEvent,
  wireMessage,
  type WireMessageOptions,
} from "../workspace/summary";
import { readTracePage } from "../../../shared/subagent-trace";
import type {
  ClientWsMessage,
  MessageDoneFrame,
  ServerWsMessage,
  TurnDescriptor,
  WorkspaceMessagesFrame,
} from "../../../shared/ws-protocol";
import type { HistoryResidency } from "../workspace/history-residency";
import type { HistoryService, NamedSession } from "../workspace/history-service";
import { isEphemeralStreamEvent } from "../workspace/stream-projection";
import { bestLineTermMatch, hasFtsPrefilter, type EntryKind } from "../workspace/history-index";
import { formulaText } from "../workspace/history-formula";
import type { ProjectManager } from "../project/manager";
import { paletteScope, projectHits } from "./palette-search";
import type { Message } from "../workspace/types";
import type { Workspace, WorkspaceCallbacks } from "../workspace/workspace";
import type { WorkspaceRegistry } from "./workspace-registry";

export type { WorkspaceMessagesFrame };

export function newMessageFrame(
  workspaceId: string,
  message: Message,
  opts?: WireMessageOptions,
): Extract<ServerWsMessage, { type: "new_message" }> {
  return {
    type: "new_message",
    workspaceId,
    message: wireMessage(message, opts),
    ...(message.status === "queued" && { queued: true }),
  };
}

type StreamArgs = Parameters<WorkspaceCallbacks["onStreamEvent"]>;
export function streamEventFrame(
  ...[workspaceId, message, event, streamAt, retryLabel]: StreamArgs
): Extract<ServerWsMessage, { type: "stream_event" }> {
  return {
    type: "stream_event",
    workspaceId,
    messageId: message.id,
    event: toWireStreamEvent(event, message),
    ...(streamAt != null && { streamAt }),
    ...(retryLabel !== undefined && { retryLabel }),
    ...((streamAt != null || retryLabel !== undefined) && { agentId: message.agentId }),
  };
}

type DoneArgs = Parameters<WorkspaceCallbacks["onMessageDone"]>;
export function messageDoneFrame(
  [workspaceId, messageId, status, content, events, patch]: DoneArgs,
  hasQueuedInput: (workspaceId: string) => boolean | undefined,
): MessageDoneFrame {
  return {
    type: "message_done",
    workspaceId,
    messageId,
    status,
    content,
    events: events?.map(toWireEvent),
    ...patch,
    ...(patch && "queuedFor" in patch && { queued: hasQueuedInput(workspaceId) }),
  };
}

export function workspaceMessagesFrame(
  workspace: Workspace,
  cursor: number | null | undefined,
  requested: number | undefined,
  asides?: WorkspaceMessagesFrame[],
): WorkspaceMessagesFrame {
  const before = cursor ?? Infinity;
  const limit =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.min(200, Math.max(0, Math.trunc(requested)))
      : 50;
  const page = summarizeHistoryPage(workspace.getMessages(), before, limit, {
    agents: workspace.agents,
    unreported: workspace.projectLink?.unreported,
  });
  return {
    type: "workspace_messages",
    workspaceId: workspace.id,
    ...page,
    extensionUi: workspace.getExtensionUi(),
    pendingDialogs: workspace.getPendingDialogs(),
    // Echoed so the client can distinguish a prepend from a newest-page resync.
    before: before === Infinity ? null : before,
    ...(asides?.length ? { asides } : undefined),
  };
}

export function messageDetailsFrame(
  workspaceId: string,
  message: Message,
): Extract<ServerWsMessage, { type: "message_details" }> {
  return {
    type: "message_details",
    workspaceId,
    messageId: message.id,
    events: (message.events ?? []).map(toWireEvent),
  };
}

interface ClientSearchState {
  seq: number;
  inFlight: boolean;
  abort?: AbortController;
  pending?: {
    seq: number;
    query: string;
    reply: (frame: ServerWsMessage) => void;
    palette: boolean;
  };
}

type TranscriptRequest = Extract<
  ClientWsMessage,
  { type: "load_messages" | "load_message_details" | "load_subagent_trace" }
>;

export class TranscriptWire {
  private readonly searchState = new WeakMap<object, ClientSearchState>();

  constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly residency: HistoryResidency,
    private readonly projects?: () => ProjectManager,
  ) {}

  callbacks(
    broadcast: (frame: ServerWsMessage) => void,
  ): Pick<WorkspaceCallbacks, "onNewMessage" | "onStreamEvent" | "onMessageDone" | "onAttention"> {
    return {
      onNewMessage: (wsId, message) =>
        broadcast(
          newMessageFrame(wsId, message, {
            agents: this.registry.any(wsId)?.agents,
            unreported: this.registry.any(wsId)?.projectLink?.unreported,
          }),
        ),
      onAttention: (workspaceId, unread, lastResult) => {
        broadcast({ type: "workspace_attention", workspaceId, unread, lastResult });
        if (lastResult === undefined) this.residency.schedule(workspaceId);
      },
      onStreamEvent: (...args) => {
        const [wsId, message, event] = args;
        broadcast(streamEventFrame(...args));
        // A finished message changed later: its turn will not save it.
        if (message.status !== "streaming" && !isEphemeralStreamEvent(event))
          this.residency.schedule(wsId);
      },
      onMessageDone: (...args) => {
        broadcast(messageDoneFrame(args, (id) => this.registry.any(id)?.hasQueuedInput));
        this.residency.schedule(args[0]);
      },
    };
  }

  listTurns(wsId: string, reqId: string): ServerWsMessage {
    // load_messages has already established residency. Never wake an evicted archive.
    const workspace = this.registry.root(wsId);
    const { inputs, replies } = transcriptTurns(
      workspace?.messagesLoaded ? workspace.getMessages() : [],
    );
    const anchors = new Set(
      this.registry.childrenOf(wsId).map((child) => child.aside?.anchorMessageId),
    );
    const turns = inputs.map((input): TurnDescriptor => {
      const reply = replies.get(input.id);
      const from = input.from;
      return {
        inputId: input.id,
        timestamp: input.timestamp,
        senderName: from?.name,
        senderRole: !from
          ? "user"
          : from.role === "peer"
            ? "lead"
            : from.role === "panel"
              ? undefined
              : from.role,
        userPreview: userPreview(input),
        replyId: reply?.id,
        agentId: reply?.agentId ?? undefined,
        agentPreview: reply && agentPreview(reply),
        hasAside: anchors.has(input.id) || (!!reply && anchors.has(reply.id)),
      };
    });
    return { type: "turns_list", wsId, reqId, turns };
  }

  reply(msg: TranscriptRequest, workspace: Workspace | undefined): ServerWsMessage | undefined {
    if (msg.type === "load_subagent_trace") {
      const message =
        workspace && this.residency.load(workspace)
          ? workspace.findMessage(msg.messageId)
          : undefined;
      return readTracePage(msg.requestId, message?.events, msg.taskId, msg);
    }
    if (!workspace || !this.residency.load(workspace)) return;
    if (msg.type === "load_message_details") {
      const message = workspace.findMessage(msg.messageId);
      return message && messageDetailsFrame(workspace.id, message);
    }
    const frame = workspaceMessagesFrame(workspace, msg.before, msg.limit);
    if (!workspace.aside && this.registry.asideCount > 0) {
      const anchorIds = new Set(frame.messages.map((m) => m.id));
      const asideFrames: WorkspaceMessagesFrame[] = [];
      for (const child of this.registry.childrenOf(workspace.id)) {
        if (!child.aside || !anchorIds.has(child.aside.anchorMessageId)) {
          continue;
        }
        const isStreaming =
          [...child.agents.values()].some((a) => a.session.isRunning) ||
          child.messages.some((m) => m.status === "streaming");
        if (child.isArchived && !isStreaming) {
          continue;
        }
        if (!this.residency.load(child)) continue;
        asideFrames.push(workspaceMessagesFrame(child, null, 200));
      }
      if (asideFrames.length) {
        return { ...frame, asides: asideFrames };
      }
    }
    return frame;
  }

  search(
    client: object,
    query: string,
    reply: (frame: ServerWsMessage) => void,
    palette = false,
  ): void {
    let state = this.searchState.get(client);
    if (!state) {
      state = { seq: 0, inFlight: false };
      this.searchState.set(client, state);
    }
    const seq = ++state.seq;
    state.abort?.abort();
    if (!query.trim()) {
      state.pending = undefined;
      if (!state.inFlight) this.searchState.delete(client);
      try {
        reply({ type: "search_results", query, hits: [] });
      } catch {}
      return;
    }
    if (state.inFlight) {
      state.pending = { seq, query, reply, palette };
      return;
    }
    this.runSearch(client, state, seq, query, reply, palette);
  }

  clearSearch(client: object): void {
    const state = this.searchState.get(client);
    if (!state) return;
    state.seq++;
    state.abort?.abort();
    state.pending = undefined;
    this.searchState.delete(client);
  }

  private runSearch(
    client: object,
    state: ClientSearchState,
    seq: number,
    query: string,
    reply: (frame: ServerWsMessage) => void,
    palette: boolean,
  ): void {
    state.inFlight = true;
    state.abort = new AbortController();
    const manager = palette ? this.projects?.() : undefined;
    const scope = manager && paletteScope(query, manager);
    const sessions = this.registry.all().flatMap(({ id, name, aside, projectLink }) => {
      const parent = aside && this.registry.root(aside.parentWorkspaceId);
      const link = aside ? parent?.projectLink : projectLink;
      if (
        scope?.scope &&
        (scope.scope === "chats" ? !!link : !scope.projects.some((p) => p.id === link?.projectId))
      )
        return [];
      return [{ id, name: aside ? `${parent?.name ?? name} · Aside` : name, aside: !!aside }];
    });
    const extras =
      manager && scope
        ? projectHits(manager, scope, state.abort.signal).catch(() => [])
        : undefined;
    void sidebarHits(
      this.residency.searchIndex,
      scope?.query ?? query,
      sessions,
      50,
      palette,
      !!scope?.scope,
    )
      .catch((error: unknown) => {
        console.error("[search]", error);
        return [];
      })
      .then(async (hits) => {
        if (state.seq !== seq) return;
        if (!extras || hits.length) reply({ type: "search_results", query, hits });
        if (!extras) return;
        const more = await extras;
        if ((more.length || !hits.length) && state.seq === seq)
          reply({ type: "search_results", query, hits: [...more, ...hits] });
      })
      .catch(() => {})
      .finally(() => {
        const next = state.pending;
        state.pending = undefined;
        if (next && state.seq === next.seq) {
          this.runSearch(client, state, next.seq, next.query, next.reply, next.palette);
        } else {
          state.inFlight = false;
          if (!state.pending && this.searchState.get(client) === state) {
            this.searchState.delete(client);
          }
        }
      });
  }
}

import type { SearchHit } from "../../../shared/workspace-types";

const SNIPPET_BEFORE = 24;
const SNIPPET_AFTER = 56;

export async function sidebarHits(
  history: HistoryService,
  query: string,
  sessions: (NamedSession & { aside?: boolean })[],
  limit: number,
  palette = false,
  scoped = false,
): Promise<SearchHit[]> {
  const clauses = parseQueryClauses(palette ? formulaText(query) : query);
  if (clauses.length === 0) return [];
  const allTerms = clauses.flat();
  const names = new Map(sessions.map((s) => [s.id, s]));
  const search = (kinds: EntryKind[], main: boolean, subagents = false) =>
    history.searchNamed(
      {
        palette,
        terms: clauses.length === 1 ? clauses[0] : [],
        ...(clauses.length > 1 && { clauses }),
        kinds,
        depth: main ? "main" : subagents ? "subagents" : undefined,
        limit: main ? limit : Math.ceil(limit / 3),
        lines: 1,
        rank: "relevance",
      },
      sessions,
    );
  const searches = [search(["said"], true)];
  if (palette && hasFtsPrefilter(clauses)) {
    if (scoped)
      searches.push(search(["said"], false, true), search(["subagent", "tool_call"], false));
    if (clauses.every((c) => c.length > 1 || [...c[0]].length >= 5 || c[0].startsWith("\\")))
      searches.push(search(["thinking", "tool_output"], false));
  }
  const hits = (await Promise.all(searches)).flatMap((r) => r.hits);
  return hits.map((h) => {
    const line = h.lines[0]?.text ?? "";
    const at = h.snippetAt ?? bestLineTermMatch(line, allTerms)?.at ?? line.length;
    const start = Math.max(0, at - SNIPPET_BEFORE);
    const end = Math.min(line.length, at + SNIPPET_AFTER);
    return {
      workspaceId: h.session,
      workspaceName: names.get(h.session)?.name ?? h.session,
      ...(palette && {
        kind: names.get(h.session)?.aside
          ? ("aside" as const)
          : h.kind === "said" && h.depth
            ? ("subagent" as const)
            : h.kind === "error"
              ? undefined
              : h.kind,
      }),
      messageId: h.message,
      timestamp: h.ts,
      snippet: `${start > 0 ? "..." : ""}${line.slice(start, end)}${end < line.length ? "..." : ""}`,
    };
  });
}
