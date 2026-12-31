import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  MemoryCard,
  MemoryRetrievalSettings,
  MemoryCardCreate,
  MemoryWsEvent,
  MemoryTraceEntry,
  MemoryTraceTurn,
  SessionMemoryTrace,
} from "../../../shared/memory";
import type { PanelToolset, PiMemoryPlan } from "../session/panel-tools";
import { replayTextTokens } from "../session/pi-token-estimate";
import { renderCardForPrompt } from "./render";
import {
  blockedMemoryIds,
  searchMemories,
  type QueryEmbedder,
  type QueryVectorMemo,
} from "./retrieval";
import type { MemoryStore } from "./store";

interface RecallHost {
  readonly retrieval: MemoryRetrievalSettings;
  store: MemoryStore;
  embedder: QueryEmbedder;
  createCard(input: MemoryCardCreate): MemoryCard;
  deleteCard(id: string): boolean;
}

interface SessionState {
  memoryBlockedIds?: string[];
}

export interface RecallOptions {
  onEvent?: (event: MemoryWsEvent) => void;
  sessionState?: (workspaceId: string, agentId: string) => SessionState | undefined;
  persistSession?: (workspaceId: string) => void;
}

interface History {
  pending?: MemoryTraceTurn;
  query?: { id?: string; projectId?: string; vectors: QueryVectorMemo };
  turns: MemoryTraceTurn[];
}

function entry(
  card: MemoryCard,
  action: MemoryTraceEntry["action"],
  reason: string,
): MemoryTraceEntry {
  return {
    cardId: card.id,
    version: card.version,
    title: card.title,
    content: card.content,
    action,
    reason,
  };
}

// Imports may contain pasted metadata even inside a prose field. Do not
// partially rewrite a card (the missing text might be its scope condition).
function hasReceipts(text: string) {
  return /\b(?:source_?ids|memory_?lineage|import_?record_?key)\b|\b(?:receipts?|lineage|sources)["']?\s*[:=]\s*\[/iu.test(
    text,
  );
}

const CORE_BUDGET = 500;

// Use the same framing and omission rules in the summary and the live request.
function memoryProjection(
  budgetChars: number,
  availableTokens = Infinity,
  skipped?: (card: MemoryCard, reason: string) => void,
  injected?: (card: MemoryCard, reason: string) => void,
) {
  const parts = { core: "", relevant: "" };
  const seen = new Set<string>();
  const include = (card: MemoryCard, core: boolean, reason: string) => {
    const text = renderCardForPrompt(card);
    if (hasReceipts(text)) return skipped?.(card, "Contains source metadata");
    if (seen.has(text)) return skipped?.(card, "Already included");
    const part = core ? "core" : "relevant";
    const next = parts[part]
      ? parts[part] + "\n\n" + text
      : `[${core ? "Core" : "Relevant"} memory. Current instructions take precedence.]\n${text}`;
    if (next.length > (core ? CORE_BUDGET : budgetChars)) {
      skipped?.(card, core ? "Outside the Core budget" : "Outside the recall budget");
      return "overflow";
    }
    if (
      replayTextTokens(next) + replayTextTokens(parts[core ? "relevant" : "core"]) >
      availableTokens
    )
      return skipped?.(card, "No space in the request");
    parts[part] = next;
    seen.add(text);
    injected?.(card, reason);
    return "included";
  };
  return { include, parts };
}

export class SessionRecall {
  // Keep recent request diagnostics only while the agent exists. Blocks are
  // preferences, so they travel with persisted workspace agent metadata.
  private readonly histories = new WeakMap<SessionState, History>();

  constructor(
    private readonly service: RecallHost,
    private readonly options: RecallOptions,
  ) {}

  private core(blocked: Set<string>, projectId?: string) {
    const cards: MemoryCard[] = [];
    for (let offset = 0; ; offset += 200) {
      const page = this.service.store.listCards({
        status: "active",
        coreOnly: true,
        limit: 200,
        offset,
      });
      cards.push(
        ...page.cards.filter(
          (card) =>
            !blocked.has(card.id) && (!card.projectScope || card.projectScope === projectId),
        ),
      );
      if (offset + page.cards.length >= page.total) return cards;
    }
  }

  trace(workspaceId: string, agentId: string, projectId?: string): SessionMemoryTrace {
    const state = this.options.sessionState?.(workspaceId, agentId);
    const blocked = blockedMemoryIds(this.service.store, state?.memoryBlockedIds);
    const settings = this.service.retrieval;
    const core: MemoryCard[] = [];
    const overflowIds: string[] = [];
    const { include, parts } = memoryProjection(settings.budgetChars);
    if (settings.layout !== "off") {
      for (const card of this.core(blocked, projectId)) {
        const result = include(card, true, "Always-on Core");
        if (result === "overflow") overflowIds.push(card.id);
        if (result) core.push(card);
      }
    }
    return {
      workspaceId,
      agentId,
      core,
      coreUsage: { usedChars: parts.core.length, budgetChars: CORE_BUDGET, overflowIds },
      blockedTitles: Object.fromEntries(
        (state?.memoryBlockedIds ?? []).map((id) => {
          const card = this.service.store.getCard(id);
          return [id, card?.title || card?.content.slice(0, 80) || "Removed card"];
        }),
      ),
      blockedIds: state?.memoryBlockedIds ?? [],
      turns: state ? (this.histories.get(state)?.turns ?? []) : [],
    };
  }

  block(workspaceId: string, agentId: string, cardId: string, blocked = true) {
    const state = this.options.sessionState?.(workspaceId, agentId);
    if (!state) throw new RangeError("Session is no longer available");
    const ids = new Set(state.memoryBlockedIds);
    if (blocked) {
      if (!this.service.store.getCard(cardId)) throw new RangeError("Card no longer exists");
      ids.add(cardId);
    } else ids.delete(cardId);
    state.memoryBlockedIds = [...ids];
    this.options.persistSession?.(workspaceId);
    this.options.onEvent?.({ kind: "trace_changed", workspaceId, agentId });
  }

  tools(
    workspaceId: string,
    agentId: string,
    projectId: string | undefined,
    allowed: () => boolean,
    memoryQuery?: () => { id: string; recentTurns: string[] } | undefined,
  ): Pick<PanelToolset, "memory" | "tools"> {
    const current = () => {
      const state = this.options.sessionState?.(workspaceId, agentId);
      if (!state || !allowed()) throw new Error("Session memory is unavailable");
      return state;
    };
    const service = this.service;
    return {
      memory: async (request, target) => {
        if (target !== agentId) return;
        const state = current();
        const history: History = this.histories.get(state) ?? { turns: [] };
        this.histories.set(state, history);
        if (request.kind === "metrics") {
          const turn = history.pending;
          if (!turn || turn.id !== request.traceId) return;
          history.pending = undefined;
          turn.cacheRead = request.cacheRead;
          turn.input = request.uncachedInput;
          turn.stablePrefixBytes = request.stablePrefixBytes;
          if (!request.injected) {
            for (const item of turn.entries)
              if (item.action === "injected") {
                item.action = "skipped";
                item.reason = "No space in the request";
              }
          }
          history.turns.unshift(turn);
          history.turns.length = Math.min(history.turns.length, 20);
          this.options.onEvent?.({ kind: "trace_changed", workspaceId, agentId });
          return;
        }
        const turn: MemoryTraceTurn = {
          id: randomUUID(),
          createdAt: Date.now(),
          entries: [],
          cacheRead: null,
          input: null,
          stablePrefixBytes: null,
        };
        history.pending = turn;
        const query = memoryQuery?.();
        const recentTurns = query?.recentTurns ?? [];
        if (
          !history.query ||
          history.query.id !== query?.id ||
          history.query.projectId !== projectId
        )
          history.query = { id: query?.id, projectId, vectors: new Map() };
        const plan = await this.plan(
          request.availableTokens,
          recentTurns,
          turn,
          history.turns[0],
          state,
          history.query.vectors,
          projectId,
        );
        if (current() === state && history.pending === turn) return plan;
      },
      tools: [
        {
          name: "memory_search",
          tier: "core",
          access: "read",
          strictArgs: true,
          description:
            "Search relevant user memories. Include archived cards only for explicit history requests. Archived results are obsolete.",
          shape: { query: z.string().trim().min(1), include_archive: z.boolean().optional() },
          handler: async ({ query, include_archive }) => {
            const state = current();
            const settings = service.retrieval;
            const results: { id: string; text: string }[] = [];
            for (const archived of include_archive === true ? [false, true] : [false]) {
              const { hits } = await searchMemories(
                service.store,
                service.embedder,
                settings,
                {
                  lastUserTurn: String(query),
                  sessionBlockedIds: state.memoryBlockedIds,
                  includeCore: true,
                },
                { projectId: projectId ?? null, archived },
              );
              for (const { card, renderedText } of hits) {
                if (!hasReceipts(card.id + "\n" + renderedText))
                  results.push({
                    id: card.id,
                    text: `[${card.status} #${card.id} v${card.version}]\n${renderedText}`,
                  });
              }
            }
            const blocked = blockedMemoryIds(service.store, current().memoryBlockedIds);
            return (
              results
                .filter((r) => !blocked.has(r.id))
                .map((r) => r.text)
                .join("\n\n") || "No matching memories."
            );
          },
        },
        {
          name: "memory_save",
          tier: "core",
          access: "write",
          strictArgs: true,
          description:
            "Save a new durable user fact or behavior the user asked you to remember. Never save quotes, secrets or source metadata. Does not replace existing cards.",
          shape: { track: z.enum(["fact", "behavior"]), content: z.string().trim().min(1) },
          handler: ({ track, content }) => {
            current();
            if (hasReceipts(String(content))) throw new Error("Save only the memory text.");
            const existing = service.store.matchingCard(String(content), projectId);
            if (existing?.status === "active") return Promise.resolve("Already saved.");
            const card = service.createCard({
              track: track === "behavior" ? "behavior" : "fact",
              content: String(content),
              protected: false,
              projectScope: projectId,
            });
            return Promise.resolve(`Saved #${card.id} v${card.version}.`);
          },
        },
        {
          name: "memory_forget",
          tier: "core",
          access: "write",
          strictArgs: true,
          description:
            "Archive an unprotected memory on user request, using the ID and version returned by memory_search. Keeps source history.",
          shape: { id: z.string().min(1), version: z.number().int().positive() },
          handler: ({ id, version }) => {
            const state = current();
            const card = service.store.getCard(String(id));
            if (
              !card ||
              card.status !== "active" ||
              blockedMemoryIds(service.store, state.memoryBlockedIds).has(card.id) ||
              (card.projectScope && card.projectScope !== projectId)
            )
              throw new Error("No such active memory.");
            if (card.protected || card.alwaysOnCore)
              throw new Error("Protected or pinned memory. Archive it in the Memory panel.");
            if (card.version !== version)
              throw new Error("Memory changed. Search again before archiving.");
            service.deleteCard(card.id);
            return Promise.resolve("Memory archived.");
          },
        },
      ],
    };
  }

  private async plan(
    availableTokens: number,
    recentTurns: string[],
    turn: MemoryTraceTurn,
    previous: MemoryTraceTurn | undefined,
    state: SessionState,
    vectorMemo: QueryVectorMemo,
    projectId?: string,
  ): Promise<PiMemoryPlan> {
    const settings = this.service.retrieval;
    const result = { traceId: turn.id, prefix: "", tail: "" };
    const skipped = (card: MemoryCard, reason: string) => {
      if (turn.entries.filter((e) => e.action === "skipped").length < settings.maxCards)
        turn.entries.push(entry(card, "skipped", reason));
    };

    const { hits } =
      settings.layout === "off"
        ? { hits: [] }
        : await searchMemories(
            this.service.store,
            this.service.embedder,
            settings,
            {
              lastUserTurn: recentTurns.at(-1) ?? "",
              recentTurns,
              sessionBlockedIds: state.memoryBlockedIds,
            },
            {
              projectId: projectId ?? null,
              skipped,
              // Share one budget across query views. Leave room inside Pi's 2500 ms
              // panel request for lexical ranking, Core and the bridge round trip.
              vectorDeadline: AbortSignal.timeout(1000),
              vectorMemo,
              onVectorFallback: (reason) => {
                turn.vectorFallback = reason;
              },
            },
          );
    // A block or library edit can land while the embedder is awaiting I/O.
    const blocked = blockedMemoryIds(this.service.store, state.memoryBlockedIds);
    const { parts, include } = memoryProjection(
      settings.budgetChars,
      availableTokens,
      skipped,
      (card, reason) => turn.entries.push(entry(card, "injected", reason)),
    );
    if (settings.layout !== "off") {
      for (const card of this.core(blocked, projectId)) include(card, true, "Always-on Core");
      for (const hit of hits) {
        const current = this.service.store.getCard(hit.card.id);
        if (current?.status !== "active" || current.version !== hit.card.version) continue;
        if (blocked.has(current.id)) {
          skipped(current, "Blocked in this session");
          continue;
        }
        include(
          current,
          false,
          hit.matchedViews.includes("last_user_turn")
            ? "Matches the latest message"
            : "Matches recent messages",
        );
      }
    }
    for (const prior of previous?.entries ?? []) {
      if (
        prior.action !== "injected" ||
        turn.entries.some(
          (e) =>
            e.action === "injected" && e.cardId === prior.cardId && e.version === prior.version,
        )
      )
        continue;
      const now = this.service.store.getCard(prior.cardId);
      const reason = blocked.has(prior.cardId)
        ? "Blocked in this session"
        : !now
          ? "Deleted"
          : now.status === "archived"
            ? "Archived"
            : now.status === "superseded"
              ? "Superseded"
              : now.version !== prior.version
                ? "Edited"
                : "";
      if (reason) {
        turn.entries = turn.entries.filter(
          (e) => e.cardId !== prior.cardId || e.version !== prior.version,
        );
        turn.entries.push({ ...prior, action: "revoked", reason });
      }
    }
    if (settings.layout === "prefix" || settings.layout === "tail") {
      result[settings.layout] = [parts.core, parts.relevant].filter(Boolean).join("\n\n");
    } else {
      result.prefix = parts.core;
      result.tail = parts.relevant;
    }
    return result;
  }
}
