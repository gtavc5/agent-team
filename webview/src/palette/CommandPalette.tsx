import {
  Fragment,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useId,
  useRef,
  useState,
} from "react";
import {
  excludesMatch,
  parsePaletteQuery,
  parseSearchQuery,
  scoreFileClauses,
} from "../../../shared/search-query";
import {
  MAX_SEARCH_OFFSET,
  SEARCH_FILES_PAGE_SIZE,
  SEARCH_PAGE_SIZE,
} from "../../../shared/ws-protocol";
import type { AgentInfo, SearchHit, SearchScope, Workspace } from "../domain/client";
import {
  useConnectionStatus,
  shallowEqual,
  useServerClient,
  useServerSelector,
  useWorkspaces,
} from "../state/serverContext";
import { fuzzyScore } from "../ui/fuzzy";
import { usePaletteT, type PaletteMessageKey } from "../ui/i18n/palette";
import { Icon } from "../ui/Icon";
import { isImeKeyEvent } from "../ui/ime";
import { recordTelemetry } from "../ui/telemetry";
import { formatRelative } from "../ui/format";
import { searchBoard, type BoardTarget } from "../project/board";
import { scoreLocalQuery } from "../ui/localSearch";
import { matchQuickPrefix, type Category, type Picker } from "./prefix";
import type { PaletteAction } from "./actions";
import { NeedReasons, NeedsAvatars, type Attention } from "../workspace/attention";
import { sessionFields, workspaceStatus } from "../workspace/agents";
import { useQuickSwitch } from "./quickSwitch";
import { AgentAvatar } from "../workspace/avatar";
import Hit from "./Snippet";

interface Props {
  actions: PaletteAction[];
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
  | { fromAuthor: string; authorAgent?: AgentInfo; subtitle?: string }
  | { hit: SearchHit }
  | { action: PaletteAction }
  | { target: BoardTarget; text: string; projectId: string; projectName: string }
  | { agent: AgentInfo }
  | { loadMore: true }
);

const groups = {
  said: "Messages",
  aside: "Asides",
  subagent: "Subagents",
  tool_call: "Tool calls",
  thinking: "Thinking",
  tool_output: "Tool output",
  file: "Files",
  code: "Code",
  board: "Board",
  note: "Notes",
} as const;

const GROUP_LABEL_KEYS: Record<string, PaletteMessageKey> = {
  Messages: "groupMessages",
  Asides: "groupAsides",
  Subagents: "groupSubagents",
  "Tool calls": "groupToolCalls",
  Thinking: "groupThinking",
  "Tool output": "groupToolOutput",
  Files: "groupFiles",
  Code: "groupCode",
  Board: "groupBoard",
  Notes: "groupNotes",
  Objectives: "groupObjectives",
  Issues: "groupIssues",
  Authors: "groupAuthors",
  "This session": "groupThisSession",
  Archived: "groupArchived",
  Sessions: "groupSessions",
  Actions: "groupActions",
  Projects: "groupProjects",
  Active: "groupActive",
  "Needs you": "groupNeedsYou",
  Unread: "groupUnread",
  Recent: "groupRecent",
  Frequent: "groupFrequent",
};

const TAB_LABEL_KEYS: Record<Category, PaletteMessageKey> = {
  Files: "tabFiles",
  Issues: "tabIssues",
  Archived: "tabArchived",
  Actions: "tabActions",
};

const BOARD_TARGET_KEYS: Record<string, PaletteMessageKey> = {
  objective: "typeObjective",
  issue: "typeIssue",
  module: "typeModule",
  group: "typeGroup",
  board: "kindBoard",
  note: "kindNote",
};

const GROUP_ORDER = Object.values(groups);
const byScore = (a: Row, b: Row) => (b.score ?? 0) - (a.score ?? 0);

export default function CommandPalette({
  initial,
  actions,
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
  const tr = usePaletteT();
  const client = useServerClient();
  const workspaces = useWorkspaces();
  const projects = useServerSelector(
    (s) =>
      s.projects.map(({ id, name, root, archivedAt, objectives }) => ({
        id,
        name,
        root,
        archivedAt,
        objectives,
      })),
    (a, b) => a.length === b.length && a.every((p, i) => shallowEqual(p, b[i])),
  );
  const issues = useServerSelector((s) => s.issues);
  const initialPrefix = focusSearch ? matchQuickPrefix(initial.text) : null;
  const [category, setCategory] = useState<Category | undefined>(() =>
    initialPrefix?.kind === "category" ? initialPrefix.category : undefined,
  );
  const { connected, connectionEpoch, snapshotReady } = useConnectionStatus();
  const [value, setValue] = useState(() =>
    initialPrefix?.kind === "category"
      ? initialPrefix.rest
      : initialPrefix?.kind === "picker"
        ? ""
        : initial.text,
  );
  const [within, setWithin] = useState<SearchScope>();
  const [filter, setFilter] = useState(() =>
    initialPrefix?.kind === "picker" ? initialPrefix.rest : "",
  );
  const supportsSession = useServerSelector((s) => s.sessionSearch);
  const room = within && workspaces.find((w) => w.id === within.workspaceId);
  const author = room?.agents.find((a) => a.id === within?.agentId);
  const [selected, setSelected] = useState("");
  const [showSyntax, setShowSyntax] = useState(false);
  const [loadingMoreOffset, setLoadingMoreOffset] = useState<number | null>(null);
  const [composition, setComposition] = useState<string>();
  const composing = composition !== undefined;
  const compositionEnd = useRef(initial.compositionEnd);
  const started = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  const query = value.trim();
  // Session-scoped text is literal, even when it starts with @project.
  const actionMode = category === "Actions";
  const scope = useMemo(
    () => (within || actionMode ? undefined : parsePaletteQuery(value, projects)),
    [value, projects, within, actionMode],
  );
  const term = scope?.query ?? query;
  const parsedTerm = useMemo(() => parseSearchQuery(term), [term]);

  // Keep the wire query intact. Only a trailing space commits the scope pill.
  const prefix = scope && /\s$/.test(scope.prefix) ? scope.prefix : "";
  const typed = prefix ? value.trimStart().slice(prefix.length) : value;
  const unavailable = !!within && (!room || !supportsSession);
  const wantFiles = category === "Files";
  const local = category && !wantFiles;
  const request = !local && (term || within) && !unavailable && !picker ? query : null;

  const activeWs = activeWsId ? workspaces.find((w) => w.id === activeWsId) : undefined;
  const activeProjectId = activeWs?.projectLink?.projectId;

  const remote = request !== null;
  // An intermediate response can arrive while the next request is debouncing.
  // Keep the last displayed page until a response matches the committed query.
  const results = useServerSelector(
    (s) => s.searchResults,
    (previous, next) => previous === next || (remote && next.query !== request),
  );

  const inFlight = useRef(false);
  useEffect(() => {
    if (!remote) return;
    return () => {
      if (inFlight.current && client.getState().connected) client.searchServer("");
      inFlight.current = false;
    };
  }, [client, remote]);

  useEffect(() => {
    setLoadingMoreOffset(null);
    if (!connected || !snapshotReady || request === null) return;

    const timer = setTimeout(() => {
      const sent = client.searchServer(request, within, wantFiles, activeProjectId);
      if (sent) inFlight.current = true;
      if (sent && !started.current) {
        started.current = true;
        recordTelemetry("search.start");
      }
    }, 150);
    // The next request supersedes the previous scan on the server.
    return () => clearTimeout(timer);
  }, [
    client,
    request,
    within,
    wantFiles,
    activeProjectId,
    connected,
    connectionEpoch,
    snapshotReady,
  ]);

  const rows: Row[] = [];
  const byProject = new Map(projects.map((p) => [p.id, p]));
  const owner = (w: Workspace) => w.projectLink && byProject.get(w.projectLink.projectId);
  const archivedAt = (w: Workspace) => w.archivedAt ?? owner(w)?.archivedAt;
  const home = !picker && !within && !query && !category;
  const { order, activeAsides, switchRank } = useQuickSwitch(
    home,
    workspaces,
    activeWsId,
    needs,
    archivedAt,
  );
  const addSession = (group: string, session: Workspace) =>
    rows.push({ group, key: session.id, session });
  const choosingProject =
    picker === "project" ||
    (!picker && !within && !actionMode && query.startsWith("@") && !scope?.prefix);
  const authorMatch = !picker && !category ? /(?:^|\s)from:([^\s"]*)$/i.exec(typed) : null;
  const choosingAuthor = authorMatch !== null;
  // Message deltas replace Workspace objects. Match only a projection of
  // searchable fields, then attach the live workspace for display and Peek.
  const candidates = useServerSelector(
    (s) => s.workspaces.map((ws) => ({ id: ws.id, fields: sessionFields(ws, owner(ws)?.name) })),
    (a, b) =>
      a.length === b.length &&
      a.every(({ id, fields }, i) => id === b[i].id && shallowEqual(fields, b[i].fields)),
  );
  const findSessions =
    picker === "session" || (!picker && !within && !home && (!category || category === "Archived"));
  const sessionScores = useMemo(() => {
    const scores = new Map<string, number>();
    if (findSessions) {
      const parsed = picker ? parseSearchQuery(filter) : parsedTerm;
      for (const { id, fields } of candidates) {
        const score = scoreLocalQuery(parsed, fields);
        if (score !== null) scores.set(id, score);
      }
    }
    return scores;
  }, [findSessions, candidates, picker, filter, parsedTerm]);
  const boardRows = useMemo(() => {
    if (!scope || picker || (category !== "Issues" && (category || !term))) return [];
    const matches: Row[] = [];
    for (const project of scope.projects) {
      for (const { target, text, score } of searchBoard(
        project,
        issues[project.id] ?? [],
        parsedTerm,
      )) {
        matches.push({
          group: target.kind === "objective" ? "Objectives" : "Issues",
          score,
          key: JSON.stringify([project.id, target.kind, target.moduleId, target.id]),
          target,
          text,
          projectId: project.id,
          projectName: project.name,
        });
      }
    }
    return matches.sort(
      (a, b) =>
        Number(a.group === "Objectives") - Number(b.group === "Objectives") || byScore(a, b),
    );
  }, [scope, picker, category, term, issues, parsedTerm]);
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
  } else if (findSessions) {
    for (const ws of workspaces) {
      if (scope && !scope.includesSession(ws.projectLink?.projectId)) continue;
      const past = archivedAt(ws) != null;
      if (category === "Archived" && !past) continue;
      if (!category && !picker && past) continue;
      const score = sessionScores.get(ws.id);
      if (score === undefined) continue;
      const group =
        picker && ws.id === activeWsId ? "This session" : past ? "Archived" : "Sessions";
      rows.push({ group, key: ws.id, session: ws, score });
    }
    rows.sort(
      (a, b) =>
        Number(b.group === "This session") - Number(a.group === "This session") ||
        Number(a.group === "Archived") - Number(b.group === "Archived") ||
        byScore(a, b) ||
        ((picker ? filter : term)
          ? (switchRank.get(b.key) ?? 0) - (switchRank.get(a.key) ?? 0)
          : 0) ||
        ("session" in a && "session" in b
          ? a.group === "Archived"
            ? archivedAt(b.session)! - archivedAt(a.session)!
            : (b.session.lastMessageAt ?? b.session.createdAt) -
              (a.session.lastMessageAt ?? a.session.createdAt)
          : 0),
    );
  }
  rows.push(...boardRows);
  const showActions =
    !picker &&
    !within &&
    !prefix &&
    (actionMode || (!category && !!term && !choosingProject && !choosingAuthor));
  const actionRows = useMemo(() => {
    if (!showActions) return [];
    const matches: Row[] = [];
    for (const action of actions) {
      const score = scoreLocalQuery(parsedTerm, [action.label, ...action.aliases]);
      if (score !== null && (actionMode || score >= 900))
        matches.push({ group: "Actions", key: "action/" + action.id, action, score });
    }
    return matches.sort(byScore);
  }, [actions, parsedTerm, actionMode, showActions]);
  rows.push(...actionRows);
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
  let hasAuthorSuggestion = false;
  if (choosingAuthor) {
    const partial = authorMatch[1];
    const seen = new Map<
      string,
      { name: string; agent?: AgentInfo; subtitle?: string; active: boolean }
    >();
    const pool =
      within && room
        ? [room]
        : workspaces.filter((ws) => !scope || scope.includesSession(ws.projectLink?.projectId));
    for (const ws of pool) {
      const isActive = ws.id === activeWsId;
      for (const ag of ws.agents) {
        const key = ag.name.toLowerCase();
        const prev = seen.get(key);
        if (!prev || (isActive && !prev.active)) {
          seen.set(key, { name: ag.name, agent: ag, subtitle: ag.model, active: isActive });
        }
      }
    }
    if (!seen.has("user")) {
      seen.set("user", { name: "user", subtitle: tr("yourMessages"), active: false });
    }
    const suggestions: Row[] = [];
    for (const entry of seen.values()) {
      const score = fuzzyScore(partial, [entry.name]);
      if (score === null) continue;
      suggestions.push({
        score: score + (entry.active ? 5 : 0),
        group: "Authors",
        key: "from:" + entry.name.toLowerCase(),
        fromAuthor: entry.name,
        authorAgent: entry.agent,
        subtitle: entry.subtitle,
      });
    }
    if (suggestions.length > 0) {
      hasAuthorSuggestion = true;
      rows.unshift(...suggestions.sort(byScore));
    }
  }
  // Legacy servers omit `results.files` and return all hit kinds in one batch.
  const compatible =
    (results.files === undefined || results.files === wantFiles) &&
    results.scope?.workspaceId === within?.workspaceId &&
    results.scope?.agentId === within?.agentId;
  const waiting = remote && (!compatible || results.query !== request);
  const stale = waiting || composing;
  const remoteTerm = waiting
    ? results.scope
      ? results.query
      : parsePaletteQuery(results.query, projects).query
    : term;
  if (remote && compatible) {
    const previous = waiting ? parseSearchQuery(remoteTerm) : parsedTerm;
    const seen = new Set<string>();
    const grouped = new Map<string, Row[]>();
    for (const hit of results.hits) {
      const isRepoHit = hit.kind === "file" || hit.kind === "code";
      if (wantFiles ? !isRepoHit : isRepoHit) continue;
      if (isRepoHit && previous.authors.length > 0) continue;
      if (
        previous.excludes.length > 0 &&
        excludesMatch(`${hit.path ?? ""} ${hit.snippet}`, previous.excludes)
      )
        continue;
      const group = groups[hit.kind ?? "said"];
      const key = JSON.stringify([
        group,
        hit.workspaceId,
        hit.messageId,
        hit.projectId,
        hit.targetId,
        hit.path,
        hit.line,
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      const matches = grouped.get(group) ?? [];
      const fileScore =
        hit.kind === "file" && hit.path ? scoreFileClauses(hit.path, previous.clauses) : 0;
      matches.push({
        group,
        key,
        hit,
        ...(isRepoHit && { score: fileScore }),
      });
      grouped.set(group, matches);
    }
    const projectBoost = (row: Row) =>
      activeProjectId && "hit" in row && row.hit.projectId === activeProjectId ? 1 : 0;
    for (const group of GROUP_ORDER) {
      const matches = grouped.get(group);
      if (!matches) continue;
      if (group === "Files" || group === "Code") {
        matches.sort(
          (a, b) =>
            projectBoost(b) - projectBoost(a) ||
            byScore(a, b) ||
            ("hit" in a && "hit" in b ? (a.hit.path?.length ?? 0) - (b.hit.path?.length ?? 0) : 0),
        );
      }
      rows.push(...matches);
    }
  }
  const currentOffset = results.offset ?? 0;
  const pageSize = wantFiles ? SEARCH_FILES_PAGE_SIZE : SEARCH_PAGE_SIZE;
  const loadingMore =
    loadingMoreOffset !== null && !waiting && currentOffset < loadingMoreOffset && connected;
  const legacyCapped =
    request !== null &&
    !waiting &&
    results.files === undefined &&
    results.more === undefined &&
    !wantFiles &&
    results.hits.filter((h) => (h.kind ?? "said") === "said").length >= SEARCH_PAGE_SIZE;
  const hasMoreResults =
    request !== null &&
    !waiting &&
    results.more === true &&
    currentOffset + pageSize <= MAX_SEARCH_OFFSET;
  const resultCount = rows.length;
  if (hasMoreResults) {
    rows.push({ group: "More", key: "__load_more__", loadMore: true });
  }
  const index = selected
    ? rows.findIndex((row) => row.key === selected)
    : rows.findIndex((row) => !waiting || !("hit" in row));
  const currentRow = rows[index];
  const active = currentRow ? `${list}-${index}` : undefined;
  const selectedKey = currentRow?.key;
  useLayoutEffect(() => {
    if (!selected && selectedKey) setSelected(selectedKey);
  }, [selected, selectedKey]);
  useEffect(() => {
    if (!index) document.getElementById(list)?.scrollTo?.(0, 0);
    else if (active) document.getElementById(active)?.scrollIntoView?.({ block: "nearest" });
  }, [active, query, filter, picker, list, index, category]);

  const resumeKeys = useEffectEvent(() => {
    if (!rows.length) return;
    const target = rows[((initial.move % rows.length) + rows.length) % rows.length];
    // A buffered Enter may navigate, but must never invoke an unseen command.
    if (initial.enter && !("action" in target)) choose(target);
    else if (initial.move) setSelected(target.key);
  });
  const resumed = useRef(false);
  useLayoutEffect(() => {
    // A warm dialog owns initial focus and must first remember its opener.
    if (!initial.focused || resumed.current) return;
    resumed.current = true;
    input.current?.focus();
    resumeKeys();
  }, [initial]);

  const availableTabs: readonly (Category | undefined)[] =
    scope?.chats && category !== "Files" && category !== "Issues"
      ? [undefined, "Archived"]
      : [undefined, "Files", "Issues", "Archived", ...(!prefix ? ["Actions" as const] : [])];

  function change(text: string) {
    setValue(text);
    setSelected("");
  }
  function handleInputChange(nextTyped: string) {
    // Cancelling composition can emit both compositionend and input with the
    // unchanged value. Keep the selected destination, even if it disappeared.
    if (nextTyped === (picker ? filter : typed)) return;
    if (picker) {
      setSelected("");
      setFilter(nextTyped);
      return;
    }
    if (focusSearch && !within && !category) {
      const quick = matchQuickPrefix(nextTyped);
      if (quick?.kind === "picker") {
        setValue(prefix);
        setFilter(quick.rest);
        setPicker(quick.picker);
        setSelected("");
        return;
      }
      if (
        quick?.kind === "category" &&
        !(scope?.chats && (quick.category === "Files" || quick.category === "Issues"))
      ) {
        setCategory(quick.category);
        change(prefix + quick.rest);
        return;
      }
    }
    change(prefix + nextTyped);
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
  function selectTab(next: Category | undefined) {
    setCategory(next);
    resetSelection();
  }
  function cycleTab(delta: 1 | -1) {
    const pos = availableTabs.indexOf(category);
    const next = availableTabs[(pos + delta + availableTabs.length) % availableTabs.length];
    selectTab(next);
  }
  function drillIntoSession(session: Workspace) {
    setCategory(undefined);
    setWithin({ workspaceId: session.id });
    setValue("");
    pick();
  }
  function groupTitle(group: string) {
    const resolved =
      home && ["Active", "Needs you", "Unread"].includes(group)
        ? rows.some(
            (row) =>
              row.group === group &&
              "session" in row &&
              (group === "Unread"
                ? !row.session.unread
                : group === "Active"
                  ? workspaceStatus(row.session, activeAsides.has(row.key)) === "idle"
                  : !needs.some((n) => n.id === row.key)),
          )
          ? "Sessions"
          : group
        : group;
    const key = GROUP_LABEL_KEYS[resolved];
    return key ? tr(key) : resolved;
  }
  function clearScope() {
    setWithin(within?.agentId ? { workspaceId: within.workspaceId } : undefined);
    pick();
  }
  function choose(row: Row) {
    if (stale && ("hit" in row || "loadMore" in row)) return;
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
    if ("fromAuthor" in row) {
      const token = /\s/.test(row.fromAuthor)
        ? `from:"${row.fromAuthor}"`
        : `from:${row.fromAuthor}`;
      const nextTyped = typed.replace(/(^|\s)from:[^\s"]*$/i, `$1${token} `);
      change(prefix + nextTyped);
      resetSelection();
      return;
    }
    if ("loadMore" in row) {
      if (loadingMore || request === null || !connected) return;
      const nextOffset = currentOffset + pageSize;
      if (nextOffset > MAX_SEARCH_OFFSET) return;
      setLoadingMoreOffset(nextOffset);
      client.searchServer(request, within, wantFiles, activeProjectId, nextOffset);
      return;
    }
    onClose();
    if ("action" in row) return row.action.run();
    if ("target" in row) return onBoard(row.projectId, row.target);
    if ("session" in row) return onPeek(row.session.id);
    const { workspaceId, path, line, kind, projectId, targetId, messageId } = row.hit;
    if (path && (kind === "file" || kind === "code")) return onFile(workspaceId, path, line);
    if (projectId && (kind === "board" || kind === "note"))
      return onBoard(projectId, targetId ? { kind, id: targetId } : undefined);
    onJump(workspaceId, messageId, term);
  }

  const canDrillSession = !picker && !within && !!currentRow && "session" in currentRow;
  const simpleToken = (s: string | undefined, max: number) =>
    s && !/\s/.test(s) && s.length <= max ? s : undefined;
  const sampleProject =
    simpleToken(activeProjectId ? byProject.get(activeProjectId)?.name : undefined, 14) ??
    projects.map((p) => simpleToken(p.name, 14)).find(Boolean) ??
    "project";
  const sampleAuthor =
    simpleToken((activeWs?.agents.find((a) => a.isDefault) ?? activeWs?.agents[0])?.name, 12) ??
    "agent";

  const hint = (label: string, example: string) =>
    focusSearch ? label + "…  " + example : label + "…";
  const placeholder = picker
    ? tr(
        picker === "project"
          ? "findPickerProject"
          : picker === "agent"
            ? "findPickerAgent"
            : "findPickerSession",
      )
    : category === "Actions"
      ? tr("findAction")
      : within
        ? hint(
            tr("searchInLabel", { name: room?.name ?? tr("searchSessionFallback") }),
            '"exact" -skip',
          )
        : category === "Files"
          ? hint(tr("filesAndCodeLabel"), "config.ts  router.ts:42  -test")
          : category === "Issues"
            ? hint(tr("issuesAndObjectivesLabel"), "compaction  -done")
            : category === "Archived"
              ? hint(tr("searchArchivedLabel"), `@${sampleProject} -old`)
              : prefix
                ? hint(tr("searchLabel"), `from:${sampleAuthor} "exact" -skip`)
                : hint(tr("searchLabel"), `@${sampleProject} from:${sampleAuthor} "exact" -skip`);

  return (
    <>
      <div className="palette-input">
        <Icon name="search" />
        {!picker && prefix && (
          <button
            type="button"
            className="palette-scope"
            aria-label={tr("clearScope")}
            title={tr("clearScope")}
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
          aria-label={tr("sessionsFilesCode")}
          placeholder={placeholder}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="search"
          aria-expanded="true"
          aria-controls={list}
          aria-activedescendant={active}
          value={composition ?? (picker ? filter : typed)}
          onChange={(e) => {
            if (composing || (e.nativeEvent as InputEvent).isComposing)
              setComposition(e.target.value);
            else handleInputChange(e.target.value);
          }}
          onCompositionStart={(e) => setComposition(e.currentTarget.value)}
          onCompositionEnd={(e) => {
            compositionEnd.current = e.timeStamp;
            setComposition(undefined);
            handleInputChange(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (isImeKeyEvent(e, composing, compositionEnd.current)) return;
            if ((e.ctrlKey && !e.metaKey && !e.altKey && e.key === "/") || e.key === "F1") {
              e.preventDefault();
              setShowSyntax((s) => !s);
              return;
            }
            if (e.key === "Tab") {
              if (
                ((picker || choosingProject) && currentRow) ||
                (hasAuthorSuggestion && currentRow && "fromAuthor" in currentRow)
              ) {
                e.preventDefault();
                choose(currentRow);
                return;
              }
              if (within) {
                if (room && room.agents.length > 1) {
                  e.preventDefault();
                  pick("agent");
                }
                // Otherwise let Tab move focus to the session/clear filter controls.
                return;
              }
              e.preventDefault();
              cycleTab(e.shiftKey ? -1 : 1);
              return;
            }
            if (
              e.key === "ArrowRight" &&
              canDrillSession &&
              currentRow &&
              "session" in currentRow &&
              e.currentTarget.selectionStart === e.currentTarget.value.length &&
              e.currentTarget.selectionEnd === e.currentTarget.value.length
            ) {
              e.preventDefault();
              drillIntoSession(currentRow.session);
              return;
            }
            if (e.key === "Backspace" && picker && !filter) {
              e.preventDefault();
              return pick();
            }
            if (e.key === "Backspace" && !picker && within && !typed) {
              e.preventDefault();
              return clearScope();
            }
            if (e.key === "Backspace" && !picker && !within && category && !typed) {
              e.preventDefault();
              return selectTab(undefined);
            }
            if (e.key === "Backspace" && !picker && prefix && !typed) {
              e.preventDefault();
              return change("");
            }
            if (!rows.length) return;
            if (e.key === "Enter") {
              e.preventDefault();
              if (currentRow) choose(currentRow);
            } else if (
              e.key === "ArrowDown" ||
              e.key === "ArrowUp" ||
              (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "n" || e.key === "p"))
            ) {
              e.preventDefault();
              const down = e.key === "ArrowDown" || e.key === "n";
              setSelected(
                rows[
                  ((index < 0 && !down ? 0 : index) + (down ? 1 : -1) + rows.length) % rows.length
                ].key,
              );
            }
          }}
        />
        <button
          type="button"
          className="palette-close"
          aria-label={picker ? tr("closePicker") : tr("closePalette")}
          title={picker ? tr("closePicker") : tr("closePalette")}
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
            {tr("back")}
          </button>
        ) : (
          <>
            {!within && (
              <div className="palette-tabs" role="group" aria-label={tr("searchCategory")}>
                {availableTabs.map((tab) => {
                  const tabKey = tab ?? "All";
                  const tabLabel = tab ? tr(TAB_LABEL_KEYS[tab]) : tr("tabAll");
                  return (
                    <button
                      type="button"
                      key={tabKey}
                      className="btn-inline btn-quiet palette-tab"
                      aria-pressed={category === tab}
                      onClick={() => selectTab(tab)}
                    >
                      {tabLabel}
                    </button>
                  );
                })}
              </div>
            )}
            {!within && !prefix && category !== "Actions" && (
              <button
                type="button"
                className="btn-inline btn-quiet"
                onClick={() => pick("project")}
              >
                {tr("projectFilter")} <Icon name="chevronDown" />
              </button>
            )}
            {category !== "Actions" && (
              <button
                type="button"
                className="btn-inline btn-quiet"
                aria-label={tr("chooseSession")}
                title={room?.name ?? tr("searchInASession")}
                onClick={() => pick("session")}
              >
                <span className="clip">
                  {within ? (room?.name ?? tr("sessionUnavailable")) : tr("inSession")}
                </span>
                <Icon name="chevronDown" />
              </button>
            )}
            {within && room && (room.agents.length > 1 || within.agentId) && (
              <button
                type="button"
                className="btn-inline"
                aria-label={tr("chooseAuthor")}
                title={author?.name ?? tr("filterByAgent")}
                onClick={() => pick("agent")}
              >
                {author && <AgentAvatar agent={author} size={16} inline />}
                <span className="clip">
                  {author?.name ?? (within.agentId ? tr("formerAgent") : tr("agentLabel"))}
                </span>
                <Icon name="chevronDown" />
              </button>
            )}
            {within && (
              <button
                type="button"
                className="btn-inline icon-btn"
                aria-label={within.agentId ? tr("clearAuthor") : tr("clearSession")}
                title={within.agentId ? tr("clearAuthor") : tr("clearSession")}
                onClick={clearScope}
              >
                <Icon name="close" />
              </button>
            )}
          </>
        )}
        {!home && (
          <span className="palette-count tnum">
            {tr(
              resultCount === 1 && !hasMoreResults && !legacyCapped ? "resultOne" : "resultMany",
              { count: resultCount, plus: hasMoreResults || legacyCapped ? "+" : "" },
            )}
          </span>
        )}
      </div>
      <div id={list} role="listbox" aria-label={tr("resultsList")} className="palette-list">
        {rows.map((row, i) => (
          <Fragment key={row.key}>
            {!("loadMore" in row) && rows[i - 1]?.group !== row.group && (
              <div role="presentation" className="palette-group">
                {groupTitle(row.group)}
              </div>
            )}
            <div
              id={`${list}-${i}`}
              className={
                "loadMore" in row
                  ? "palette-row palette-load-more"
                  : home
                    ? "palette-row palette-quick"
                    : "agent" in row
                      ? "palette-row palette-agent"
                      : "palette-row"
              }
              role="option"
              aria-selected={i === index}
              aria-disabled={(("hit" in row || "loadMore" in row) && stale) || undefined}
              aria-busy={"loadMore" in row ? loadingMore : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(row)}
            >
              {"loadMore" in row ? (
                <span className="palette-more-label">
                  {loadingMore ? (
                    <>
                      <span className="palette-spinner" aria-hidden="true" />
                      {tr("loadingMore")}
                    </>
                  ) : (
                    tr("showMore")
                  )}
                </span>
              ) : "session" in row && home ? (
                <QuickRow
                  ws={row.session}
                  project={owner(row.session)?.name}
                  need={needs.find((n) => n.id === row.session.id)}
                  aside={activeAsides.has(row.session.id)}
                />
              ) : "action" in row ? (
                <>
                  <span className="palette-type">{tr("typeAction")}</span>
                  <div className="palette-main">
                    <strong>{row.action.label}</strong>
                  </div>
                  {row.action.shortcut && (
                    <span>
                      <kbd>{row.action.shortcut}</kbd>
                    </span>
                  )}
                </>
              ) : "target" in row ? (
                <>
                  <span className="palette-type">
                    {BOARD_TARGET_KEYS[row.target.kind]
                      ? tr(BOARD_TARGET_KEYS[row.target.kind])
                      : row.target.kind[0].toUpperCase() + row.target.kind.slice(1)}
                  </span>
                  <div className="palette-main">
                    <strong>
                      <span className="palette-project clip">{row.projectName}</span>
                      <span className="clip">{row.target.id}</span>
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
                <Hit hit={row.hit} term={remoteTerm} scoped={!!within} />
              ) : "scope" in row ? (
                <>
                  <span className="palette-type">
                    {row.key === "chats" ? tr("typeChats") : tr("typeProject")}
                  </span>
                  <div className="palette-main">
                    <strong>
                      <span className="clip">@{row.name}</span>
                    </strong>
                    {row.root && <small className="clip">{row.root}</small>}
                  </div>
                  <span>{tr("typeFilter")}</span>
                </>
              ) : "fromAuthor" in row ? (
                <>
                  {row.authorAgent ? (
                    <span className="palette-author">
                      <AgentAvatar agent={row.authorAgent} size={22} inline />
                    </span>
                  ) : (
                    <span className="palette-type">{tr("typeAuthor")}</span>
                  )}
                  <div className="palette-main">
                    <strong>
                      <span className="clip">from:{row.fromAuthor}</span>
                    </strong>
                    {row.subtitle && <small className="clip">{row.subtitle}</small>}
                  </div>
                  <span>{tr("typeFilter")}</span>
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
                ? tr("sessionSearchNeedsServer")
                : tr("sessionUnavailable")
              : waiting
                ? connected
                  ? tr("searching")
                  : tr("offline")
                : category === "Files" && !term && !picker
                  ? tr("tryFilesExample")
                  : home
                    ? tr("noOtherSessions")
                    : tr("noResults")}
          </div>
        )}
      </div>
      {showSyntax && (
        <div className="palette-syntax" role="region" aria-label={tr("syntaxExamples")}>
          <span>
            <code>A B</code> / <code>A AND B</code>
          </span>
          <span>{tr("syntaxBoth")}</span>
          <span>
            <code>A OR B</code>
          </span>
          <span>{tr("syntaxEither")}</span>
          <span>
            <code>"exact phrase"</code>
          </span>
          <span>{tr("syntaxExact")}</span>
          <span>
            <code>-skip</code>
          </span>
          <span>{tr("syntaxExclude")}</span>
          <span>
            <code>@{sampleProject}</code> <code>from:{sampleAuthor}</code>{" "}
            {focusSearch && (
              <>
                <code>'file</code> <code>s </code>
              </>
            )}
          </span>
          <span>{tr("syntaxScope")}</span>
        </div>
      )}
      <footer>
        {onWorkspaces && (
          <button type="button" className="btn-inline btn-quiet" onClick={onWorkspaces}>
            <Icon name="sidebar" /> {tr("workspaces")}
          </button>
        )}
        <span className="palette-keys">
          {!within && (
            <span className="palette-hint">
              <kbd>Tab</kbd>{" "}
              {picker || choosingProject || hasAuthorSuggestion
                ? tr("hintComplete")
                : tr("hintSwitch")}
            </span>
          )}
          {canDrillSession && (
            <span className="palette-hint">
              <kbd>→</kbd> {tr("hintSearchInside")}
            </span>
          )}
          <span className="palette-hint">
            <kbd>↑</kbd>
            <kbd>↓</kbd> {tr("hintMove")}
          </span>
          <span className="palette-hint">
            <kbd>Enter</kbd> {picker ? tr("hintSelect") : tr("hintOpen")}
          </span>
        </span>
        <button
          type="button"
          className="btn-inline btn-quiet palette-syntax-toggle"
          aria-label={tr("syntaxToggle")}
          aria-expanded={showSyntax}
          title={tr("syntaxToggleTitle")}
          onClick={() => setShowSyntax((s) => !s)}
        >
          ?
        </button>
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
  const tr = usePaletteT();
  const branch = ws.git?.branch;
  return (
    <>
      <span className="palette-type">
        {archived
          ? tr("typeArchived")
          : ws.projectLink?.role === "lead"
            ? tr("typeLead")
            : project
              ? tr("typeSession")
              : tr("typeChat")}
      </span>
      <div className="palette-main">
        <strong title={ws.name}>
          {project && project !== ws.name && (
            <span className="palette-project clip">{project}</span>
          )}
          <span className="clip">{ws.name}</span>
        </strong>
        <small className="clip">
          {branch ? <code>{branch}</code> : ws.agents.map((a) => a.name).join(", ") || ws.cwd}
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
  const tr = usePaletteT();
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
              state === "aside"
                ? tr("activeAside")
                : state === "waiting"
                  ? tr("waiting")
                  : tr("working")
            }
          />
        ) : (
          <Icon name="clock" />
        )}
      </span>
      <strong className="clip" title={ws.name}>
        {ws.name}
      </strong>
      {project !== ws.name && <small className="clip">{project ?? tr("typeChats")}</small>}
      {ws.pendingLeadReview && <span className="review-tag">Lead review</span>}
      {!!ws.unread && (
        <span
          role="img"
          className="attention-badge"
          aria-label={tr("unreadBadge", { count: ws.unread })}
        >
          {ws.unread}
        </span>
      )}
      {need && <NeedReasons reasons={need.reasons} />}
    </>
  );
}
