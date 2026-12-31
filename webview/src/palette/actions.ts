import { useMemo, type RefObject } from "react";
import type { Workspace } from "../domain/client";
import type { ClientState } from "../state/clientStore";
import { shallowEqual, useServerClient, useServerSelector } from "../state/serverContext";
import { usePaletteT, type PaletteMessageKey } from "../ui/i18n/palette";
import { workspaceStatus } from "../workspace/agents";

export interface PaletteAction {
  id: string;
  label: string;
  aliases: string[];
  shortcut?: string;
  run: () => void;
}

function context(state: ClientState, id: string | null) {
  const connected = state.connected && state.snapshotReady;
  const ws = state.workspaces.find((w) => w.id === id);
  const project = ws?.projectLink && state.projects.find((p) => p.id === ws.projectLink?.projectId);
  const live = connected && ws && ws.id !== "replay-demo";
  const writable =
    live &&
    ws.archivedAt == null &&
    (!ws.projectLink || (project && project.archivedAt == null && project.status !== "sealed"));
  const idle = (w: Workspace) => !w.queued && workspaceStatus(w) === "idle";
  return {
    app: "app",
    online: connected ? "app" : null,
    ws: ws?.id,
    project: project?.id,
    live: live ? id : null,
    terminal: writable && !state.hosts.some((h) => h.id === ws.hostId && !h.connected) ? id : null,
    archive:
      writable &&
      ws.projectLink?.role !== "lead" &&
      idle(ws) &&
      !state.asides.some(
        (a) => a.aside?.parentWorkspaceId === id && a.archivedAt == null && !idle(a),
      )
        ? id
        : null,
  };
}

// Each guard resolves to the destination ID, or null when unavailable.
const catalog = {
  chat: ["online", "actionChat", ["New Chat", "Create chat", "新建聊天", "新建对话"], "⌘N"],
  project: ["online", "actionProject", ["New Project", "Create project", "新建项目"]],
  board: [
    "project",
    "actionBoard",
    ["Current Project Board", "Board", "Project board", "项目看板", "看板"],
  ],
  usage: ["online", "actionUsage", ["Usage", "Usage dashboard", "用量", "使用统计"]],
  sidebar: ["app", "actionSidebar", ["Toggle Sidebar", "Sidebar", "切换侧栏", "侧边栏"], "⌘B"],
  files: ["live", "actionFiles", ["Open Files", "Files", "文件", "打开文件"]],
  terminal: [
    "terminal",
    "actionTerminal",
    ["Open Terminal", "Terminal", "WebShell", "终端", "打开终端"],
  ],
  context: [
    "live",
    "actionContext",
    [
      "Open Memory",
      "Memory",
      "Open Session Context",
      "Session context",
      "Context",
      "记忆",
      "长期记忆",
      "会话上下文",
      "上下文",
    ],
  ],
  agents: ["ws", "actionAgents", ["Open Agents", "Agents", "智能体", "代理"]],
  archive: [
    "archive",
    "actionArchive",
    ["Archive Current Session", "Archive session", "归档当前会话", "归档聊天"],
  ],
  snapshot: [
    "online",
    "actionSnapshot",
    ["Capture Debug Snapshot", "Debug snapshot", "Snapshot", "调试快照", "捕获调试快照"],
    "Alt+Shift+S",
  ],
  replay: ["app", "actionReplay", ["Replay Demo", "Demo", "回放演示", "演示"]],
} satisfies Record<
  string,
  [keyof ReturnType<typeof context>, PaletteMessageKey, string[], string?]
>;

type Action = keyof typeof catalog;

export function usePaletteActions(
  open: boolean,
  activeWsId: string | null,
  selectedWsId: RefObject<string | null>,
  handlers: Record<Action, (target: string) => void>,
) {
  const tr = usePaletteT();
  const client = useServerClient();
  const ctx = useServerSelector(
    (state) => (open ? context(state, activeWsId) : null),
    (a, b) => a === b || (!!a && !!b && shallowEqual(a, b)),
  );
  return useMemo(() => {
    const actions: PaletteAction[] = [];
    if (!ctx) return actions;
    for (const key of Object.keys(catalog) as Action[]) {
      const [when, labelKey, aliases, shortcut] = catalog[key];
      const target = ctx[when];
      if (!target) continue;
      actions.push({
        id: key + "/" + target,
        label: tr(labelKey),
        aliases,
        shortcut,
        run() {
          // A socket update or pending switch can invalidate a still-visible row.
          if (target === context(client.getState(), selectedWsId.current)[when])
            handlers[key](target);
        },
      });
    }
    return actions;
  }, [ctx, client, selectedWsId, handlers, tr]);
}
