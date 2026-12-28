import { useState } from "react";
import { useServerSelector } from "../state/serverContext";
import type { Workspace } from "../domain/client";
import type { Attention } from "../workspace/attention";
import { workspaceStatus } from "../workspace/agents";
import { readSwitches } from "../workspace/viewSettings";

function switchRanks() {
  const visits = new Map<string, number>();
  for (const id of readSwitches()) visits.set(id, (visits.get(id) ?? 0) + 1);
  // Switches are newest first. A stable sort breaks frequency ties by recency.
  const ordered = [...visits].sort((a, b) => b[1] - a[1]);
  return {
    frequent: ordered.filter(([, count]) => count > 1).map(([id]) => id),
    rank: new Map(ordered.map(([id], i) => [id, ordered.length - i])),
  };
}

function suggestions(
  sessions: readonly Workspace[],
  recent: string[],
  needs: Attention["items"],
  activeAsides: Set<string>,
  frequent: string[],
) {
  const available = new Set(sessions.map((ws) => ws.id));
  const picks = new Map<string, string>();
  function take(ids: string[], label: string, limit = Infinity) {
    for (const id of ids) {
      if (limit <= 0) break;
      if (!available.delete(id)) continue;
      picks.set(id, label);
      limit--;
    }
  }
  take(recent, "Recent", 3);
  const decisions = needs.filter((n) =>
    n.reasons.some((reason) => reason !== "Failed" && reason !== "Missed"),
  );
  const pending = needs.map((n) => n.id);
  take(
    decisions.map((n) => n.id),
    "Needs you",
  );
  take(pending, "Needs you", 2);
  const newest = [...sessions].sort(
    (a, b) => (b.lastMessageAt ?? b.createdAt) - (a.lastMessageAt ?? a.createdAt),
  );
  take(
    newest
      .filter((ws) => workspaceStatus(ws, activeAsides.has(ws.id)) !== "idle")
      .map((ws) => ws.id),
    "Active",
    4,
  );
  take(frequent, "Frequent", 3);
  take(pending, "Needs you");
  take(
    newest.filter((w) => w.unread).map((w) => w.id),
    "Unread",
  );
  take([...recent, ...newest.map((ws) => ws.id)], "Sessions", 6 - picks.size);
  return picks;
}

// Rank once on open (or the first snapshot). Keep live activity markers up
// to date without moving a destination under the pointer.
export function useQuickSwitch(
  home: boolean,
  workspaces: Workspace[],
  activeWsId: string | null,
  needs: Attention["items"],
  archivedAt: (ws: Workspace) => number | null | undefined,
) {
  const [{ frequent, rank: switchRank }] = useState(switchRanks);
  const recent = useServerSelector((s) => s.uiPrefs?.recentWsIds);
  const asides = useServerSelector((s) => s.asides);
  const activeAsides = new Set<string>();
  for (const aside of asides) {
    if (aside.aside && workspaceStatus(aside) !== "idle")
      activeAsides.add(aside.aside.parentWorkspaceId);
  }
  const rank = () =>
    suggestions(
      workspaces.filter((w) => w.id !== activeWsId && archivedAt(w) == null),
      recent ?? [],
      needs,
      activeAsides,
      frequent,
    );
  const [order, setOrder] = useState(() => (workspaces.length ? rank() : null));
  if (!order && workspaces.length) setOrder(rank());
  else if (order && home) {
    // A new decision should be reachable immediately without moving existing rows.
    const incoming = needs.filter(({ id }) => id !== activeWsId && !order.has(id));
    const unread = workspaces.filter(
      (w) => w.unread && w.id !== activeWsId && !order.has(w.id) && archivedAt(w) == null,
    );
    if (incoming.length || unread.length) {
      const next = new Map(order);
      for (const { id } of unread) next.set(id, "Unread");
      for (const { id } of incoming) next.set(id, "Needs you");
      setOrder(next);
    }
  }
  return { order, activeAsides, switchRank };
}
