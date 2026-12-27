import type { UiPrefs } from "../../../shared/workspace-types";
import { readJson, writeAtomicJson } from "../storage/atomic-write";
import type { YaatLayout } from "../storage/layout";

// A navigation is a single MRU promotion, never a browser's stale copy of
// the list. Neither visits nor the browser-local pin touch manual ordering.
export class SidebarPreferences {
  snapshot: UiPrefs;

  constructor(private readonly layout: YaatLayout) {
    const order = readJson<Omit<UiPrefs, "recentWsIds">>(
      layout.sidebarOrder,
      undefined,
      layout.root,
    );
    this.snapshot = {
      projectOrder: order?.projectOrder ?? [],
      sessionOrder: order?.sessionOrder,
      recentWsIds: readJson<string[]>(layout.recentWorkspaces, undefined, layout.root) ?? [],
    };
  }

  visit(id: string) {
    const previous = this.snapshot.recentWsIds;
    if (previous[0] === id) return false;
    const recentWsIds = [id, ...previous.filter((w) => w !== id)].slice(0, 20);
    writeAtomicJson(this.layout.recentWorkspaces, recentWsIds);
    this.snapshot = { ...this.snapshot, recentWsIds };
    return true;
  }

  order(ids: string[], projectId?: string) {
    const { projectOrder, sessionOrder } = this.snapshot;
    const order = projectId
      ? { projectOrder, sessionOrder: { ...sessionOrder, [projectId]: ids } }
      : { projectOrder: ids, sessionOrder };
    writeAtomicJson(this.layout.sidebarOrder, order);
    this.snapshot = { ...this.snapshot, ...order };
  }
}
