import { useWorkspaceT } from "../ui/i18n/workspace";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Workspace } from "../domain/client";
import {
  canFoldIdleWorkers,
  canFoldWorker,
  initialIdleWorkers,
  type WorkspaceGroup,
} from "./groups";

export const FOLDED_IDLE_STORAGE_KEY = "sidebarFoldedIdle";

function readFoldedWorkerIds(): ReadonlySet<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(FOLDED_IDLE_STORAGE_KEY) ?? "[]");
    return new Set(
      Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [],
    );
  } catch {
    return new Set();
  }
}

function writeFoldedWorkerIds(ids: ReadonlySet<string>): void {
  try {
    if (ids.size) localStorage.setItem(FOLDED_IDLE_STORAGE_KEY, JSON.stringify([...ids]));
    else localStorage.removeItem(FOLDED_IDLE_STORAGE_KEY);
  } catch {
    // Private mode: the choice lasts for this mount.
  }
}

export function useWorkerFolding(
  groups: WorkspaceGroup[],
  activeWsId: string | null,
  now: number,
  snapshotReady: boolean,
) {
  const manualFolded = useRef<ReadonlySet<string> | null>(null);
  if (manualFolded.current === null) manualFolded.current = readFoldedWorkerIds();
  const [foldedIdle, setFoldedIdle] = useState<ReadonlySet<string>>(
    () =>
      new Set([
        ...manualFolded.current!,
        ...(snapshotReady ? groups.flatMap((g) => initialIdleWorkers(g, activeWsId, now)) : []),
      ]),
  );
  const [showIdle, setShowIdle] = useState<ReadonlySet<string>>(new Set());
  const bootstrapped = useRef(snapshotReady && groups.length > 0);
  useLayoutEffect(() => {
    const bootstrap = snapshotReady && !bootstrapped.current && groups.length > 0;
    if (bootstrap) bootstrapped.current = true;
    // Only an authoritative init (including an empty one) may prune storage.
    if (snapshotReady) {
      const eligible = new Set(
        groups
          .filter(canFoldIdleWorkers)
          .flatMap((g) => g.workspaces)
          .filter((w) => canFoldWorker(w, activeWsId))
          .map((w) => w.id),
      );
      const automatic = bootstrap
        ? groups.flatMap((g) => initialIdleWorkers(g, activeWsId, now))
        : [];
      // Reconcile before every read and write so another tab's fold is not
      // replaced by this mount's cached set.
      const durable = readFoldedWorkerIds();
      manualFolded.current = durable;
      setFoldedIdle((prev) => {
        const next = new Set([...prev, ...durable, ...automatic].filter((id) => eligible.has(id)));
        return next.size === prev.size && [...next].every((id) => prev.has(id)) ? prev : next;
      });
      const next = new Set([...durable].filter((id) => eligible.has(id)));
      if (next.size !== durable.size) {
        manualFolded.current = next;
        writeFoldedWorkerIds(next);
      }
    }
  }, [groups, activeWsId, now, snapshotReady]);
  return {
    rows(group: WorkspaceGroup, items: Workspace[]) {
      const allowIdleFold = canFoldIdleWorkers(group);
      const idle = allowIdleFold
        ? items.filter((w) => foldedIdle.has(w.id) && canFoldWorker(w, activeWsId))
        : [];
      const visible = items.filter((w) => !idle.includes(w));
      const foldable = allowIdleFold ? visible.filter((w) => canFoldWorker(w, activeWsId)) : [];
      const idleOpen = showIdle.has(group.key);
      const toggleIdle = () =>
        setShowIdle((prev) => {
          const next = new Set(prev);
          if (!next.delete(group.key)) next.add(group.key);
          return next;
        });
      const foldIdle = () => {
        const manual = new Set([
          ...readFoldedWorkerIds(),
          ...manualFolded.current!,
          ...foldable.map((w) => w.id),
        ]);
        manualFolded.current = manual;
        writeFoldedWorkerIds(manual);
        setFoldedIdle((prev) => new Set([...prev, ...foldable.map((w) => w.id)]));
        setShowIdle((prev) => {
          const next = new Set(prev);
          next.delete(group.key);
          return next;
        });
      };
      return { idle, visible, foldable, idleOpen, toggleIdle, foldIdle };
    },
  };
}

export function WorkerFoldRows({
  group,
  items,
  folding,
  renderRow,
}: {
  group: WorkspaceGroup;
  items: Workspace[];
  folding: ReturnType<typeof useWorkerFolding>;
  renderRow: (workspace: Workspace) => ReactNode;
}) {
  const tr = useWorkspaceT();
  const { idle, visible, foldable, idleOpen, toggleIdle, foldIdle } = folding.rows(group, items);
  return (
    <>
      {visible.map((ws) => renderRow(ws))}
      {idle.length > 0 ? (
        <>
          <div className="ws-idle-row">
            <button
              type="button"
              className="ws-idle-toggle"
              aria-expanded={idleOpen}
              aria-label={
                idleOpen
                  ? tr(idle.length === 1 ? "hideFoldedSession" : "hideFoldedSessions", {
                      count: idle.length,
                    })
                  : tr(idle.length === 1 ? "showFoldedSession" : "showFoldedSessions", {
                      count: idle.length,
                    })
              }
              title={
                idleOpen
                  ? tr(idle.length === 1 ? "hideFoldedSession" : "hideFoldedSessions", {
                      count: idle.length,
                    })
                  : tr(idle.length === 1 ? "showFoldedSession" : "showFoldedSessions", {
                      count: idle.length,
                    })
              }
              onClick={toggleIdle}
            >
              <span className="events-toggle" aria-hidden="true">
                ▸
              </span>
              <span className="ws-idle-label clip">
                {tr("idleSessions", { count: idle.length })}
              </span>
            </button>
            {foldable.length > 0 && (
              <button
                type="button"
                className="ws-idle-fold"
                title={tr(foldable.length === 1 ? "foldIdleTitle" : "foldIdlePluralTitle", {
                  count: foldable.length,
                })}
                onClick={(e) => {
                  e.stopPropagation();
                  foldIdle();
                }}
              >
                {tr("foldMoreIdle", { count: foldable.length })}
              </button>
            )}
          </div>
          {idleOpen && idle.map((ws) => renderRow(ws))}
        </>
      ) : foldable.length > 0 ? (
        <div className="ws-idle-row">
          <button type="button" className="ws-idle-toggle" onClick={foldIdle}>
            {tr("foldIdle", { count: foldable.length })}
          </button>
        </div>
      ) : null}
    </>
  );
}
