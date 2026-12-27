import {
  Fragment,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useId,
  useRef,
  useState,
} from "react";
import { parsePaletteQuery } from "../../../shared/search-query";
import type { AgentInfo, SearchHit, SearchScope, Workspace } from "../domain/client";
import {
  useConnectionStatus,
  useProjects,
  useServerClient,
  useServerSelector,
  useWorkspaces,
} from "../state/serverContext";
import { fuzzyScore } from "../ui/fuzzy";
import { Icon } from "../ui/Icon";
import { isImeKeyEvent } from "../ui/ime";
import { recordTelemetry } from "../ui/telemetry";
import { formatRelative } from "../ui/format";
import type { BoardTarget } from "../project/board";
import { issueEntries } from "../project/issues";
import { NeedReasons, NeedsAvatars, type Attention } from "../workspace/attention";
import { workspaceStatus } from "../workspace/agents";
import { useQuickSwitch } from "./quickSwitch";
import { AgentAvatar } from "../workspace/avatar";
import Hit from "./Snippet";

export type Picker = "session" | "agent" | "project";
type Category = "Archived" | "Issues" | "Files" | "Sessions";
interface Props {
  needs: Attention["items"];
  focusSearch: boolean;
  onWorkspaces?: () => void;
  initial: { text: string; move: number; enter: boolean; focused: boolean; compositionEnd: number };
  picker?: Picker;
  setPicker: (mode?: Picker) => void;
  activeWsId: string | null;
  onClose: () => void;
  onPeek: (wsId: string) => void;
  onJump: (wsId: string, msgId: string, query: string) => void;
  onFile: (wsId: string, path: string, line?: number) => void;
  onBoard: (projectId: string, target?: BoardTarget) => void;
}

type Row = { group: string; key: string; score?: number } & (
  | { session: Workspace }
  | { scope: string; name: string; root?: string | null }
  | { hit: SearchHit }
  | { issue: string; text: string; projectId: string; projectName: string }
  | { agent: AgentInfo }
);

const groups = {
  file: "Files",
  code: "Code",
  board: "Board",
  note: "Notes",
  said: "Messages",
  aside: "Asides",
  subagent: "Subagents",
  tool_call: "Tool calls",
  thinking: "Thinking",
  tool_output: "Tool output",
};

export default function CommandPalette({
  initial,
  needs,
  focusSearch,
  onWorkspaces,
  picker,
  setPicker,
  activeWsId,
  onClose,
  onPeek,
  onJump,
  onFile,
  onBoard,
}: Props) {
  const client = useServerClient();
  const workspaces = useWorkspaces();
  const projects = useProjects();
  const issues = useServerSelector((s) => s.issues);
  const [category, setCategory] = useState<Category>();
  const results = useServerSelector((s) => s.searchResults);
  const { connected, connectionEpoch, snapshotReady } = useConnectionStatus();
  const [value, setValue] = useState(initial.text);
  const [within, setWithin] = useState<SearchScope>();
  const [filter, setFilter] = useState("");
  const supportsSession = useServerSelector((s) => s.sessionSearch);
  const room = within && workspaces.find((w) => w.id === within.workspaceId);
  const author = room?.agents.find((a) => a.id === within?.agentId);
  const [selected, setSelected] = useState("");
  const [composing, setComposing] = useState(false);
  const compositionEnd = useRef(initial.compositionEnd);
  const started = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  const query = value.trim();
  // Session-scoped text is literal, even when it starts with @project.
  const scope = within ? undefined : parsePaletteQuery(value, projects);
  const term = scope?.query ?? query;
  // Keep the wire query intact. Only a trailing space commits the scope pill.
  const prefix = scope && /\s$/.test(scope.prefix) ? scope.prefix : "";
  const typed = prefix ? value.trimStart().slice(prefix.length) : value;
  const unavailable = !!within && (!room || !supportsSession);
  const local = category && category !== "Files";
  const request =
    !local && (term || within) && !unavailable && !composing && !picker ? query : null;

  useEffect(() => {
    if (!connected || !snapshotReady || request === null) return;
    let sent = false;
    const timer = setTimeout(() => {
      sent = client.searchServer(request, within);
      if (sent && !started.current) {
        started.current = true;
        recordTelemetry("search.start");
      }
    }, 150);
    // Cancel the previous repo scan immediately, not after the next debounce.
    return () => {
      clearTimeout(timer);
      if (sent && client.getState().connected) client.searchServer("");
    };
  }, [client, request, within, connected, connectionEpoch, snapshotReady]);

  const rows: Row[] = [];
  const byProject = new Map(projects.map((p) => [p.id, p]));
  const owner = (w: Workspace) => w.projectLink && byProject.get(w.projectLink.projectId);
  const archivedAt = (w: Workspace) => w.archivedAt ?? owner(w)?.archivedAt;
  const home = !picker && !within && !query && !category;
  const { order, activeAsides } = useQuickSwitch(home, workspaces, activeWsId, needs, archivedAt);
  const addSession = (group: string, session: Workspace) =>
    rows.push({ group, key: session.id, session });
  const byScore = (a: Row, b: Row) => (b.score ?? 0) - (a.score ?? 0);
  const choosingProject =
    picker === "project" || (!picker && !within && query.startsWith("@") && !scope?.prefix);
  if (picker === "agent") {
    for (const agent of room?.agents ?? []) {
      const score = fuzzyScore(filter, [agent.name, agent.model]);
      if (score !== null) rows.push({ group: "Authors", score, agent, key: agent.id });
    }
    rows.sort(byScore);
  } else if (home) {
    const byId = new Map(workspaces.map((w) => [w.id, w]));
    for (const [id, group] of order ?? []) {
      const ws = byId.get(id);
      if (!ws || ws.id === activeWsId || archivedAt(ws) != null) continue;
      addSession(group, ws);
    }
  } else if (!picker && category === "Issues" && scope) {
    for (const p of scope.projects) {
      for (const { issue } of issueEntries(issues[p.id] ?? [])) {
        const score = fuzzyScore(term, [issue.id, p.name, issue.text, ...issue.tags]);
        if (score === null) continue;
        rows.push({
          group: "Issues",
          score,
          key: "issue/" + p.id + "/" + issue.id,
          issue: issue.id,
          text: issue.text,
          projectName: p.name,
          projectId: p.id,
        });
      }
    }
    rows.sort(byScore);
  } else if (picker === "session" || (!picker && !within && category !== "Files")) {
    for (const ws of workspaces) {
      if (scope && !scope.includesSession(ws.projectLink?.projectId)) continue;
      const past = archivedAt(ws) != null;
      if (category === "Archived" && !past) continue;
      if (category === "Sessions" && past) continue;
      const score = fuzzyScore(picker ? filter : term, [ws.name, owner(ws)?.name, ws.git?.branch]);
      if (score === null) continue;
      const group =
        picker && ws.id === activeWsId ? "This session" : past ? "Archived" : "Sessions";
      rows.push({ group, key: ws.id, session: ws, score });
    }
    rows.sort(
      (a, b) =>
        Number(b.group === "This session") - Number(a.group === "This session") ||
        Number(a.group === "Archived") - Number(b.group === "Archived") ||
        byScore(a, b) ||
        ("session" in a && "session" in b
          ? a.group === "Archived"
            ? archivedAt(b.session)! - archivedAt(a.session)!
            : (b.session.lastMessageAt ?? b.session.createdAt) -
              (a.session.lastMessageAt ?? a.session.createdAt)
          : 0),
    );
  }
  if (choosingProject) {
    const text = picker ? filter : query.slice(1);
    const suggestions: Row[] = [];
    for (const p of projects) {
      const score = fuzzyScore(text, [p.name]);
      if (score === null) continue;
      suggestions.push({
        score,
        group: "Projects",
        key: "project:" + p.id,
        name: p.name,
        root: p.root,
        scope: `@${p.id}`,
      });
    }
    const score = fuzzyScore(text, ["chats"]);
    if (category !== "Issues" && category !== "Files" && score !== null)
      suggestions.push({ score, group: "Projects", key: "chats", name: "chats", scope: "@chats" });
    // Folding removes @, so session hits may now share the typed project prefix.
    rows.unshift(...suggestions.sort(byScore));
  }
  const waiting =
    request !== null &&
    (results.query !== request ||
      results.scope?.workspaceId !== within?.workspaceId ||
      results.scope?.agentId !== within?.agentId);
  if (request !== null && !waiting) {
    const grouped = new Map<string, Row[]>();
    for (const hit of results.hits) {
      if (category === "Files" && hit.kind !== "file" && hit.kind !== "code") continue;
      const group = groups[hit.kind ?? "said"];
      const matches = grouped.get(group) ?? [];
      matches.push({ group, key: group + "/" + matches.length, hit });
      grouped.set(group, matches);
    }
    for (const matches of grouped.values()) rows.push(...matches);
  }
  const index = Math.max(
    0,
    rows.findIndex((row) => row.key === selected),
  );
  const active = rows.length ? `${list}-${index}` : undefined;
  useEffect(() => {
    if (!index) document.getElementById(list)?.scrollTo?.(0, 0);
    else if (active) document.getElementById(active)?.scrollIntoView?.({ block: "nearest" });
  }, [active, query, filter, picker, list, index, category]);

  const resumeKeys = useEffectEvent(() => {
    if (!rows.length) return;
    const target = rows[((initial.move % rows.length) + rows.length) % rows.length];
    if (initial.enter) choose(target);
    else if (initial.move) setSelected(target.key);
  });
  useLayoutEffect(() => {
    // A warm dialog owns initial focus and must first remember its opener.
    if (!initial.focused) return;
    initial.focused = false;
    input.current?.focus();
    resumeKeys();
  }, [initial]);

  function change(text: string) {
    setValue(text);
    setSelected("");
  }
  function resetSelection() {
    setSelected("");
    if (focusSearch) input.current?.focus();
  }
  function pick(mode?: Picker) {
    setFilter("");
    setPicker(mode);
    resetSelection();
  }
  function toggle(next: Category) {
    setCategory(category === next ? undefined : next);
    resetSelection();
  }
  function groupTitle(group: string) {
    if (!home || (group !== "Active" && group !== "Needs you")) return group;
    const changed = rows.some(
      (row) =>
        row.group === group &&
        "session" in row &&
        (group === "Active"
          ? workspaceStatus(row.session, activeAsides.has(row.key)) === "idle"
          : !needs.some((n) => n.id === row.key)),
    );
    return changed ? "Sessions" : group;
  }
  function clearScope() {
    setWithin(within?.agentId ? { workspaceId: within.workspaceId } : undefined);
    pick();
  }
  function choose(row: Row) {
    if ("agent" in row) {
      if (!room) return;
      setWithin({ workspaceId: room.id, agentId: row.agent.id });
      return pick();
    }
    if ("session" in row && picker) {
      setCategory(undefined);
      setWithin({ workspaceId: row.session.id });
      setValue(term);
      return pick();
    }
    if ("scope" in row) {
      const keep = picker ? term : "";
      setValue(`${row.scope} ${keep}`);
      return pick();
    }
    onClose();
    if ("issue" in row) return onBoard(row.projectId, { kind: "issue", id: row.issue });
    if ("session" in row) return onPeek(row.session.id);
    const { workspaceId, path, line, kind, projectId, targetId, messageId } = row.hit;
    if (path && (kind === "file" || kind === "code")) return onFile(workspaceId, path, line);
    if (projectId && (kind === "board" || kind === "note"))
      return onBoard(projectId, targetId ? { kind, id: targetId } : undefined);
    onJump(workspaceId, messageId, term);
  }

  return (
    <>
      <div className="palette-input">
        <Icon name="search" />
        {!picker && prefix && (
          <button
            type="button"
            className="palette-scope"
            aria-label="Clear scope"
            title="Clear scope"
            onClick={() => {
              setValue(typed);
              resetSelection();
            }}
          >
            <span className="clip">@{scope?.projects[0]?.name ?? "chats"}</span>
            <Icon name="close" />
          </button>
        )}
        <input
          ref={input}
          data-dialog-focus
          role="combobox"
          aria-label="Sessions, files, code…"
          placeholder={
            picker
              ? `Find a${picker === "agent" ? "n" : ""} ${picker}…`
              : within
                ? "Search messages…"
                : category
                  ? category === "Files"
                    ? "Files and code…"
                    : "Search " + category.toLowerCase() + "…"
                  : prefix
                    ? "Filter…"
                    : "Sessions, files, code…"
          }
          autoComplete="off"
          aria-expanded="true"
          aria-controls={list}
          aria-activedescendant={active}
          value={picker ? filter : typed}
          onChange={(e) => {
            if (picker) {
              setSelected("");
              setFilter(e.target.value);
            } else change(prefix + e.target.value);
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(e) => {
            compositionEnd.current = e.timeStamp;
            setComposing(false);
            if (!picker) change(prefix + e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (isImeKeyEvent(e, composing, compositionEnd.current)) return;
            if (e.key === "Backspace" && picker && !filter) {
              e.preventDefault();
              return pick();
            }
            if (e.key === "Backspace" && !picker && within && !typed) {
              e.preventDefault();
              return clearScope();
            }
            if (e.key === "Backspace" && !picker && prefix && !typed) {
              e.preventDefault();
              return change("");
            }
            if (!rows.length) return;
            if (e.key === "Enter") {
              e.preventDefault();
              choose(rows[index]);
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setSelected(
                rows[(index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length].key,
              );
            }
          }}
        />
        <button
          type="button"
          className="palette-close"
          aria-label={picker ? "Close picker" : "Close palette"}
          title={picker ? "Close picker" : "Close palette"}
          onClick={picker ? () => pick() : onClose}
        >
          <kbd>Esc</kbd>
          <Icon name="close" />
        </button>
      </div>
      <div className="palette-filters">
        {picker ? (
          <button type="button" className="btn-inline btn-quiet" onClick={() => pick()}>
            <Icon name="arrowLeft" />
            Back
          </button>
        ) : (
          <>
            {!within && !prefix && (
              <button
                type="button"
                className="btn-inline btn-quiet"
                onClick={() => pick("project")}
              >
                Project <Icon name="chevronDown" />
              </button>
            )}
            <button
              type="button"
              className="btn-inline btn-quiet"
              aria-label="Choose session"
              title={room?.name ?? "Search in a session"}
              onClick={() => pick("session")}
            >
              <span className="clip">
                {within ? (room?.name ?? "Session unavailable") : "In session"}
              </span>
              <Icon name="chevronDown" />
            </button>
            {within && room && (room.agents.length > 1 || within.agentId) && (
              <button
                type="button"
                className="btn-inline"
                aria-label="Choose author"
                title={author?.name ?? "Filter by agent"}
                onClick={() => pick("agent")}
              >
                {author && <AgentAvatar agent={author} size={16} inline />}
                <span className="clip">
                  {author?.name ?? (within.agentId ? "Former agent" : "Agent")}
                </span>
                <Icon name="chevronDown" />
              </button>
            )}
            {within && (
              <button
                type="button"
                className="btn-inline icon-btn"
                aria-label={within.agentId ? "Clear author" : "Clear session"}
                title={within.agentId ? "Clear author" : "Clear session"}
                onClick={clearScope}
              >
                <Icon name="close" />
              </button>
            )}
          </>
        )}
        {!within &&
          !picker &&
          (!scope?.chats || category === "Files" || category === "Issues") &&
          (["Issues", "Files"] as const).map((kind) => (
            <button
              type="button"
              key={kind}
              className="btn-inline btn-quiet"
              aria-pressed={category === kind}
              onClick={() => toggle(kind)}
            >
              {kind}
            </button>
          ))}
        {!home && (
          <span className="palette-count tnum">
            {rows.length} {rows.length === 1 ? "result" : "results"}
          </span>
        )}
      </div>
      <div id={list} role="listbox" aria-label="Results" className="palette-list">
        {rows.map((row, i) => (
          <Fragment key={row.key}>
            {rows[i - 1]?.group !== row.group && (
              <div role="presentation" className="palette-group">
                {groupTitle(row.group)}
              </div>
            )}
            <div
              id={`${list}-${i}`}
              className={
                home
                  ? "palette-row palette-quick"
                  : "agent" in row
                    ? "palette-row palette-agent"
                    : "palette-row"
              }
              role="option"
              aria-selected={i === index}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(row)}
            >
              {"session" in row && home ? (
                <QuickRow
                  ws={row.session}
                  project={owner(row.session)?.name}
                  need={needs.find((n) => n.id === row.session.id)}
                  aside={activeAsides.has(row.session.id)}
                />
              ) : "issue" in row ? (
                <>
                  <span className="palette-type">Issue</span>
                  <div className="palette-main">
                    <strong>
                      <span className="palette-project clip">{row.projectName}</span>
                      <span className="clip">{row.issue}</span>
                    </strong>
                    <span className="palette-hit">{row.text}</span>
                  </div>
                </>
              ) : "agent" in row ? (
                <>
                  <AgentAvatar agent={row.agent} size={22} inline />
                  <strong className="clip">{row.agent.name}</strong>
                  <span className="clip">{row.agent.model}</span>
                </>
              ) : "hit" in row ? (
                <Hit hit={row.hit} term={term} scoped={!!within} />
              ) : "scope" in row ? (
                <>
                  <span className="palette-type">{row.key === "chats" ? "Chats" : "Project"}</span>
                  <div className="palette-main">
                    <strong>
                      <span className="clip">@{row.name}</span>
                    </strong>
                    {row.root && <small className="clip">{row.root}</small>}
                  </div>
                  <span>Filter</span>
                </>
              ) : (
                <SessionRow
                  ws={row.session}
                  project={owner(row.session)?.name}
                  archived={archivedAt(row.session) != null}
                />
              )}
            </div>
          </Fragment>
        ))}
        {(waiting || !rows.length) && (
          <div className="palette-group" role="status">
            {!picker && unavailable
              ? room
                ? "Session search requires the updated server."
                : "Session unavailable"
              : waiting
                ? connected
                  ? "Searching…"
                  : "Offline"
                : category === "Files" && !term && !picker
                  ? "Type to find files and code"
                  : home
                    ? "No other sessions"
                    : "No results"}
          </div>
        )}
      </div>
      <footer>
        {onWorkspaces && (
          <button type="button" className="btn-inline btn-quiet" onClick={onWorkspaces}>
            <Icon name="sidebar" /> Workspaces
          </button>
        )}
        {!picker && !within && (
          <>
            <button
              type="button"
              className="btn-inline btn-quiet"
              aria-pressed={category === "Sessions"}
              onClick={() => toggle("Sessions")}
            >
              Sessions
            </button>
            <button
              type="button"
              className="btn-inline btn-quiet"
              aria-pressed={category === "Archived"}
              onClick={() => toggle("Archived")}
            >
              <Icon name="archive" /> Archived
            </button>
          </>
        )}
        <span className="palette-keys">
          <kbd>↑</kbd>
          <kbd>↓</kbd> Navigate <kbd>Enter</kbd> {picker ? "Select" : "Open"}
        </span>
      </footer>
    </>
  );
}

function SessionRow({
  ws,
  project,
  archived,
}: {
  ws: Workspace;
  project?: string;
  archived: boolean;
}) {
  const branch = ws.git?.branch;
  return (
    <>
      <span className="palette-type">
        {archived
          ? "Archived"
          : ws.projectLink?.role === "lead"
            ? "Lead"
            : project
              ? "Session"
              : "Chat"}
      </span>
      <div className="palette-main">
        <strong title={ws.name}>
          {project && project !== ws.name && (
            <span className="palette-project clip">{project}</span>
          )}
          <span className="clip">{ws.name}</span>
        </strong>
        <small className="clip">
          {branch ? <code>{branch}</code> : ws.agents.map((a) => a.name).join(" · ") || ws.cwd}
        </small>
      </div>
      <span className="tnum">{formatRelative(ws.lastMessageAt ?? ws.createdAt)}</span>
    </>
  );
}

function QuickRow({
  ws,
  project,
  need,
  aside,
}: {
  ws: Workspace;
  project?: string;
  need?: Attention["items"][number];
  aside: boolean;
}) {
  const state = workspaceStatus(ws, aside);
  return (
    <>
      <span className="quick-icon">
        {need?.agents.length ? (
          <NeedsAvatars agents={need.agents} size={20} />
        ) : state !== "idle" ? (
          <span
            className="quick-dot"
            data-state={state}
            role="img"
            aria-label={
              state === "aside" ? "Active aside" : state === "waiting" ? "Waiting" : "Working"
            }
          />
        ) : (
          <Icon name="clock" />
        )}
      </span>
      <strong className="clip" title={ws.name}>
        {ws.name}
      </strong>
      {project !== ws.name && <small className="clip">{project ?? "Chats"}</small>}
      {need && <NeedReasons reasons={need.reasons} />}
    </>
  );
}
