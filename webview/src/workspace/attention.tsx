import { Icon, type IconName } from "../ui/Icon";
import { useWorkspaceT, type WorkspaceMessageKey } from "../ui/i18n/workspace";
import { recordTelemetry } from "../ui/telemetry";
import { AgentAvatar } from "./avatar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  NeedsDismissRole,
  NeedsDismissWorkspaceState,
  NeedsDismissalDetail,
} from "../../../shared/telemetry";
import type { AgentInfo, UiDialogRequest, Workspace } from "../domain/client";
import { dialogSessionId } from "../state/uiDialogs";
import { useServerSelector } from "../state/serverContext";

const dialogReasons = {
  questions: "Ask",
  confirm: "Confirm",
  select: "Select",
  input: "Input",
  editor: "Input",
} as const satisfies Record<UiDialogRequest["method"], string>;

export type Reason =
  (typeof dialogReasons)[keyof typeof dialogReasons] | "Failed" | "Missed" | "Review";

interface FailureSourceMeta {
  id: string;
  key: string;
  watermark: number;
}

export interface Need {
  id: string;
  name: string;
  context: string;
  agents: AgentInfo[];
  reasons: Reason[];
  failureKeys?: readonly string[];
  failureSources?: readonly FailureSourceMeta[];
  reviewToken?: number;
  missedIds?: readonly string[];
  dialogIds?: readonly string[];
  lastActivityAt: number;
  telemetryBase: Omit<NeedsDismissalDetail, "idle_ms">;
}

interface PersistedNeedsDismissals {
  review: Record<string, number>;
  failed: Record<string, number>;
  missed: string[];
}

const DISMISS_STORAGE_KEY = "yaat:needs-dismissed:v1";

function emptyPersisted(): PersistedNeedsDismissals {
  return { review: {}, failed: {}, missed: [] };
}

function readNumberMap(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

function loadPersistedDismissals(): PersistedNeedsDismissals {
  try {
    const raw = localStorage.getItem(DISMISS_STORAGE_KEY);
    if (!raw) return emptyPersisted();
    const parsed = JSON.parse(raw) as Partial<PersistedNeedsDismissals>;
    return {
      review: readNumberMap(parsed.review),
      failed: readNumberMap(parsed.failed),
      missed: Array.isArray(parsed.missed)
        ? parsed.missed.filter((id): id is string => typeof id === "string")
        : [],
    };
  } catch {
    return emptyPersisted();
  }
}

function savePersistedDismissals(state: PersistedNeedsDismissals): void {
  try {
    if (
      !Object.keys(state.review).length &&
      !Object.keys(state.failed).length &&
      !state.missed.length
    ) {
      localStorage.removeItem(DISMISS_STORAGE_KEY);
      return;
    }
    localStorage.setItem(DISMISS_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage may be unavailable or full; keep in-memory dismissals working.
  }
}

function workspaceRole(ws: Workspace): NeedsDismissRole {
  const link = ws.projectLink;
  if (!link) return "chat";
  if (link.role === "lead") return "lead";
  if (link.isolated) return "worker_isolated";
  if (link.unreported) return "worker_unreported";
  return "worker";
}

function workspaceState(ws: Workspace): NeedsDismissWorkspaceState {
  if (ws.agents.some((a) => a.busy || a.state === "working")) return "working";
  if (ws.agents.some((a) => a.state === "waiting")) return "waiting";
  if (ws.hasTerminalFailure) return "error";
  return "idle";
}

function sourceWatermark(ws: Workspace): number {
  return ws.lastMessageAt ?? ws.createdAt;
}

interface FailureOccurrence {
  key: string;
  epoch: number;
  watermark: number;
}

// Track stable failure occurrence keys per failing source (root workspace or
// child Aside). A key advances only on a false -> true transition of
// hasTerminalFailure, never when unrelated messages bump lastMessageAt.
function useFailureOccurrences(workspaces: readonly Workspace[], asides: readonly Workspace[]) {
  const prevFailed = useRef(new Set<string>());
  const epochs = useRef(new Map<string, number>());

  const occurrences = useMemo(() => {
    const nextFailed = new Set<string>();
    const active = new Map<string, FailureOccurrence>();
    for (const item of [...workspaces, ...asides]) {
      if (item.archivedAt != null || !item.hasTerminalFailure) continue;
      nextFailed.add(item.id);
      let epoch = epochs.current.get(item.id) ?? 0;
      if (!prevFailed.current.has(item.id)) {
        epoch += 1;
        epochs.current.set(item.id, epoch);
      }
      active.set(item.id, {
        key: `${item.id}:${epoch}`,
        epoch,
        watermark: sourceWatermark(item),
      });
    }
    prevFailed.current = nextFailed;
    return active;
  }, [workspaces, asides]);

  return occurrences;
}

// Only user actions belong in Needs you. Lead review is a session status,
// even when it coexists with a question or a request for user review.
export function useAttention(activeWsId: string | null) {
  const [persisted, setPersisted] = useState<PersistedNeedsDismissals>(loadPersistedDismissals);
  const [dismissedFailureKeys, setDismissedFailureKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [dismissedDialogIds, setDismissedDialogIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [seenKeys, setSeenKeys] = useState<ReadonlySet<string>>(() => new Set());

  // Merge mutations against fresh localStorage so concurrent tabs never clobber
  // each other's dismissals, and sync when another tab updates the same key.
  const updatePersisted = useCallback(
    (mutate: (current: PersistedNeedsDismissals) => PersistedNeedsDismissals | null) => {
      const latest = loadPersistedDismissals();
      const next = mutate(latest);
      if (!next) return;
      savePersistedDismissals(next);
      setPersisted(next);
    },
    [],
  );

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === DISMISS_STORAGE_KEY) {
        setPersisted(loadPersistedDismissals());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const markFailureSeen = useCallback((keys: readonly string[]) => {
    if (!keys.length) return;
    setSeenKeys((old) => {
      let changed = false;
      const next = new Set(old);
      for (const k of keys) {
        if (!next.has(k)) {
          next.add(k);
          changed = true;
        }
      }
      return changed ? next : old;
    });
  }, []);

  const workspaces = useServerSelector((s) => s.workspaces);
  const asides = useServerSelector((s) => s.asides);
  const projects = useServerSelector((s) => s.projects);
  const pendingDialogs = useServerSelector((s) => s.pendingDialogs);

  const failuresBySource = useFailureOccurrences(workspaces, asides);

  // Promote persisted failure dismissals into in-memory epoch keys on initial
  // sight so subsequent unrelated lastMessageAt updates do not resurrect them.
  useEffect(() => {
    const promoted: string[] = [];
    for (const [sourceId, info] of failuresBySource) {
      if (
        info.epoch === 1 &&
        persisted.failed[sourceId] === info.watermark &&
        !dismissedFailureKeys.has(info.key)
      ) {
        promoted.push(info.key);
      }
    }
    if (!promoted.length) return;
    setDismissedFailureKeys((old) => {
      const next = new Set(old);
      for (const key of promoted) next.add(key);
      return next;
    });
  }, [failuresBySource, persisted.failed, dismissedFailureKeys]);

  // Prune persisted dismissals once the workspace is loaded and the underlying
  // state has moved on, so localStorage stays bounded and new occurrences surface.
  useEffect(() => {
    if (!workspaces.length) return;
    const wsById = new Map(workspaces.map((w) => [w.id, w]));
    const sourceById = new Map<string, Workspace>();
    for (const w of workspaces) sourceById.set(w.id, w);
    for (const a of asides) sourceById.set(a.id, a);
    const liveMissed = new Set<string>();
    for (const w of workspaces) {
      if (w.archivedAt != null) continue;
      for (const s of w.schedules ?? []) {
        if (s.status === "missed") liveMissed.add(s.id);
      }
    }
    updatePersisted((current) => {
      let changed = false;
      const review: Record<string, number> = {};
      for (const [id, token] of Object.entries(current.review)) {
        const ws = wsById.get(id);
        if (!ws || ws.archivedAt != null || !ws.needsReview || sourceWatermark(ws) !== token) {
          changed = true;
          continue;
        }
        review[id] = token;
      }
      const failed: Record<string, number> = {};
      for (const [id, watermark] of Object.entries(current.failed)) {
        const src = sourceById.get(id);
        if (!src || src.archivedAt != null || !src.hasTerminalFailure) {
          changed = true;
          continue;
        }
        failed[id] = watermark;
      }
      const missed = current.missed.filter((id) => liveMissed.has(id));
      if (missed.length !== current.missed.length) changed = true;
      return changed ? { review, failed, missed } : null;
    });
  }, [workspaces, asides, updatePersisted]);

  const dismissNeed = useCallback(
    (need: Need) => {
      recordTelemetry("needs.dismiss", "trigger", {
        ...need.telemetryBase,
        idle_ms: Math.max(0, Math.round(Date.now() - need.lastActivityAt)),
      });
      if (need.failureSources?.length) {
        setDismissedFailureKeys((old) => {
          let changed = false;
          const next = new Set(old);
          for (const source of need.failureSources!) {
            if (!next.has(source.key)) {
              next.add(source.key);
              changed = true;
            }
          }
          return changed ? next : old;
        });
      }
      if (need.dialogIds?.length) {
        setDismissedDialogIds((old) => {
          let changed = false;
          const next = new Set(old);
          for (const id of need.dialogIds!) {
            if (!next.has(id)) {
              next.add(id);
              changed = true;
            }
          }
          return changed ? next : old;
        });
      }
      if (need.reviewToken !== undefined || need.failureSources?.length || need.missedIds?.length) {
        updatePersisted((current) => {
          const review =
            need.reviewToken !== undefined
              ? { ...current.review, [need.id]: need.reviewToken }
              : current.review;
          const failed = need.failureSources?.length ? { ...current.failed } : current.failed;
          if (need.failureSources?.length) {
            for (const source of need.failureSources) failed[source.id] = source.watermark;
          }
          let missed = current.missed;
          if (need.missedIds?.length) {
            const set = new Set(current.missed);
            for (const id of need.missedIds) set.add(id);
            missed = [...set];
          }
          return { review, failed, missed };
        });
      }
    },
    [updatePersisted],
  );

  const previousActive = useRef<string | null>(activeWsId);
  useEffect(() => {
    // Switching into a failed session clears it from Needs you ("acknowledged")
    // while preserving the sidebar red ring until recovery or explicit Dismiss.
    if (activeWsId && activeWsId !== previousActive.current) {
      const activeKeys: string[] = [];
      const rootInfo = failuresBySource.get(activeWsId);
      if (rootInfo) activeKeys.push(rootInfo.key);
      for (const aside of asides) {
        if (aside.aside?.parentWorkspaceId === activeWsId && aside.archivedAt == null) {
          const asideInfo = failuresBySource.get(aside.id);
          if (asideInfo) activeKeys.push(asideInfo.key);
        }
      }
      if (activeKeys.length) markFailureSeen(activeKeys);
    }
    previousActive.current = activeWsId;
  }, [activeWsId, asides, failuresBySource, markFailureSeen]);

  const isFailureDismissed = useCallback(
    (sourceId: string, info: FailureOccurrence) =>
      dismissedFailureKeys.has(info.key) ||
      (info.epoch === 1 && persisted.failed[sourceId] === info.watermark),
    [dismissedFailureKeys, persisted.failed],
  );

  const activeFailureSources = useMemo(() => {
    const active = new Set<string>();
    for (const [sourceId, info] of failuresBySource) {
      if (!isFailureDismissed(sourceId, info)) active.add(sourceId);
    }
    return active;
  }, [failuresBySource, isFailureDismissed]);

  const dismissedMissedSet = useMemo(() => new Set(persisted.missed), [persisted.missed]);

  const summary = useMemo(() => {
    const items: Need[] = [];
    let unread = 0;
    const owners = new Map(projects.map((p) => [p.id, p]));
    const requests = new Map<string, UiDialogRequest[]>();
    const asidesByParent = new Map<string, Workspace[]>();
    for (const aside of asides) {
      const parentId = aside.aside?.parentWorkspaceId;
      if (!parentId || aside.archivedAt != null) continue;
      const list = asidesByParent.get(parentId);
      if (list) list.push(aside);
      else asidesByParent.set(parentId, [aside]);
    }
    for (const dialog of pendingDialogs) {
      if (dismissedDialogIds.has(dialog.requestId)) continue;
      const id = dialogSessionId(dialog.workspaceId, asides);
      const group = requests.get(id);
      if (group) group.push(dialog);
      else requests.set(id, [dialog]);
    }
    for (const ws of workspaces) {
      const owner = ws.projectLink && owners.get(ws.projectLink.projectId);
      if (ws.archivedAt != null || owner?.archivedAt != null) continue;
      if (ws.id !== activeWsId && ws.unread) unread++;
      const dialogs = requests.get(ws.id);
      const missed = ws.schedules?.filter(
        (s) => s.status === "missed" && !dismissedMissedSet.has(s.id),
      );
      const childAsides = asidesByParent.get(ws.id) ?? [];

      const unacknowledgedKeys: string[] = [];
      const failureSources: FailureSourceMeta[] = [];
      const rootInfo = failuresBySource.get(ws.id);
      if (rootInfo && !isFailureDismissed(ws.id, rootInfo) && !seenKeys.has(rootInfo.key)) {
        unacknowledgedKeys.push(rootInfo.key);
        failureSources.push({ id: ws.id, key: rootInfo.key, watermark: rootInfo.watermark });
      }
      const failedAsides: Workspace[] = [];
      for (const aside of childAsides) {
        const asideInfo = failuresBySource.get(aside.id);
        if (asideInfo && !isFailureDismissed(aside.id, asideInfo) && !seenKeys.has(asideInfo.key)) {
          unacknowledgedKeys.push(asideInfo.key);
          failureSources.push({
            id: aside.id,
            key: asideInfo.key,
            watermark: asideInfo.watermark,
          });
          failedAsides.push(aside);
        }
      }
      const failed = unacknowledgedKeys.length > 0;
      const lastActivityAt = sourceWatermark(ws);
      const needsReview = Boolean(ws.needsReview) && persisted.review[ws.id] !== lastActivityAt;
      if (!dialogs?.length && !missed?.length && !failed && !needsReview) continue;
      const reasons: Reason[] = [...new Set(dialogs?.map((d) => dialogReasons[d.method]))];
      if (needsReview) reasons.push("Review");
      if (failed) reasons.push("Failed");
      if (missed?.length) reasons.push("Missed");
      const agents = new Map<string, AgentInfo>();
      for (const d of dialogs ?? []) {
        const source = d.workspaceId === ws.id ? ws : asides.find((a) => a.id === d.workspaceId);
        const agent = source?.agents.find((a) => a.id === d.agentId);
        if (agent) agents.set(source?.aside ? `Aside · ${agent.name}` : agent.name, agent);
      }
      for (const schedule of missed ?? []) {
        const agent = schedule.agentId
          ? ws.agents.find((a) => a.id === schedule.agentId)
          : (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
        if (agent) agents.set(agent.name, agent);
      }
      for (const aside of failedAsides) {
        const agent = aside.agents.find((a) => a.isDefault) ?? aside.agents[0];
        if (agent) agents.set(`Aside · ${agent.name}`, agent);
      }
      if (!agents.size && ws.agents.length === 1) agents.set(ws.agents[0].name, ws.agents[0]);
      const dialogMethods = [...new Set((dialogs ?? []).map((d) => d.method))].sort();
      items.push({
        id: ws.id,
        name: ws.name,
        context: [owner?.name ?? "Chats", ...agents.keys()].join(" · "),
        agents: [...agents.values()],
        reasons,
        failureKeys: failed ? unacknowledgedKeys : undefined,
        failureSources: failed ? failureSources : undefined,
        reviewToken: needsReview ? lastActivityAt : undefined,
        missedIds: missed?.length ? missed.map((s) => s.id) : undefined,
        dialogIds: dialogs?.length ? dialogs.map((d) => d.requestId) : undefined,
        lastActivityAt,
        telemetryBase: {
          workspace_id: ws.id,
          project_id: ws.projectLink?.projectId ?? null,
          role: workspaceRole(ws),
          reasons: [...reasons].sort(),
          workspace_state: workspaceState(ws),
          unread: Math.max(0, Math.floor(ws.unread ?? 0)),
          is_active: ws.id === activeWsId,
          pending_lead_review: Boolean(ws.pendingLeadReview),
          has_terminal_failure: Boolean(ws.hasTerminalFailure),
          failed_aside_count: failedAsides.length,
          missed_count: missed?.length ?? 0,
          dialog_methods: dialogMethods,
        },
      });
    }
    return { items, unread };
  }, [
    workspaces,
    projects,
    pendingDialogs,
    asides,
    activeWsId,
    failuresBySource,
    isFailureDismissed,
    seenKeys,
    persisted.review,
    dismissedMissedSet,
    dismissedDialogIds,
  ]);

  return {
    ...summary,
    dismissNeed,
    markFailureSeen,
    // Source IDs (root workspace or child Aside) whose failure is currently active
    // and has NOT been explicitly dismissed via Needs you ×.
    activeFailureSources,
  };
}

export type Attention = ReturnType<typeof useAttention>;

const reasonIcons = {
  Review: ["eye", "needReview"],
  Ask: ["question", "needAsk"],
  Confirm: ["check", "needConfirm"],
  Select: ["outline", "needSelect"],
  Input: ["pen", "needInput"],
  Missed: ["clock", "needMissed"],
  Failed: ["alert", "needFailed"],
} as const satisfies Record<Reason, readonly [IconName, WorkspaceMessageKey]>;

export function NeedsAvatars({ agents, size }: { agents: AgentInfo[]; size: number }) {
  const visible = new Map(agents.map((a) => [a.name, a]));
  return (
    <span className="ws-avatars">
      {[...visible.values()].slice(0, 3).map((agent) => (
        <AgentAvatar key={agent.name} agent={agent} size={size} inline />
      ))}
    </span>
  );
}

export function NeedReasons({ reasons }: { reasons: Reason[] }) {
  const tr = useWorkspaceT();
  return (
    <span className="needs-reasons">
      {reasons.map((reason) => {
        const [icon, descriptionKey] = reasonIcons[reason];
        const description = tr(descriptionKey);
        return (
          <span
            key={reason}
            data-reason={reason}
            role="img"
            aria-label={description}
            title={description}
          >
            <Icon name={icon} />
          </span>
        );
      })}
    </span>
  );
}
