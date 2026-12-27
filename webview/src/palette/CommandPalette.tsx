import {
  Fragment,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  excludesMatch,
  parsePaletteQuery,
  parseSearchQuery,
  scoreFileClauses,
  type ParsedSearchQuery,
} from "../../../shared/search-query";
import {
  MAX_SEARCH_OFFSET,
  SEARCH_FILES_PAGE_SIZE,
  SEARCH_PAGE_SIZE,
} from "../../../shared/ws-protocol";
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
type Category = "Archived" | "Issues" | "Files";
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
  | { fromAuthor: string; authorAgent?: AgentInfo; subtitle?: string }
  | { hit: SearchHit }
  | { issue: string; text: string; projectId: string; projectName: string }
  | { agent: AgentInfo }
  | { loadMore: true }
);

const groups = {
  said: "Messages",
  aside: "Asides",
  board: "Board",
  note: "Notes",
  subagent: "Subagents",
  tool_call: "Tool calls",
  thinking: "Thinking",
  tool_output: "Tool output",
  file: "Files",
  code: "Code",
} as const;

const GROUP_ORDER = Object.values(groups);

// Score local rows (Sessions / Issues) with full OR, AND, "quoted phrase", and -exclude semantics.
function scoreLocalQuery(
  fields: readonly (string | null | undefined)[],
  parsed: ParsedSearchQuery,
  fuzzy: (query: string, fields: (string | null | undefined)[]) => number | null,
): number | null {
  const joined = fields.filter(Boolean).join(" ");
  if (excludesMatch(joined, parsed.excludes)) return null;
  if (parsed.richClauses.length === 0) return 0;
  const lowerFields = fields.map((f) => (f ?? "").toLowerCase());
  let best: number | null = null;
  for (const clause of parsed.richClauses) {
    let total = 0;
    let matched = true;
    for (const term of clause) {
      if (term.quoted) {
        const needle = term.text.toLowerCase();
        if (!lowerFields.some((f) => f.includes(needle))) {
          matched = false;
          break;
        }
        total += 100;
      } else {
        const s = fuzzy(term.text, [...fields]);
        if (s === null) {
          matched = false;
          break;
        }
        total += s;
      }
    }
    if (matched && (best === null || total > best)) best = total;
  }
  return best;
}

// Alfred-style quick prefixes at the start of the query (after any @project scope).
type QuickPrefix =
  | { kind: "category"; category: Category; rest: string }
  | { kind: "picker"; picker: Picker; rest: string };

function matchQuickPrefix(text: string): QuickPrefix | null {
  if (text.startsWith("'")) return { kind: "category", category: "Files", rest: text.slice(1) };
  if (/^f\s/i.test(text)) return { kind: "category", category: "Files", rest: text.slice(2) };
  if (/^i\s/i.test(text)) return { kind: "category", category: "Issues", rest: text.slice(2) };
  if (/^a\s/i.test(text)) return { kind: "category", category: "Archived", rest: text.slice(2) };
  if (/^s\s/i.test(text)) return { kind: "picker", picker: "session", rest: text.slice(2) };
  return null;
}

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
  const initialPrefix = matchQuickPrefix(initial.text);
  const [category, setCategory] = useState<Category | undefined>(() =>
    initialPrefix?.kind === "category" ? initialPrefix.category : undefined,
  );
  const results = useServerSelector((s) => s.searchResults);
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
  const initialPickerApplied = useRef(false);
  useEffect(() => {
    if (initialPickerApplied.current) return;
    initialPickerApplied.current = true;
    if (initialPrefix?.kind === "picker") setPicker(initialPrefix.picker);
  }, [initialPrefix, setPicker]);
  const supportsSession = useServerSelector((s) => s.sessionSearch);
  const room = within && workspaces.find((w) => w.id === within.workspaceId);
  const author = room?.agents.find((a) => a.id === within?.agentId);
  const [selected, setSelected] = useState("");
  const [showSyntax, setShowSyntax] = useState(false);
  const [loadingMoreOffset, setLoadingMoreOffset] = useState<number | null>(null);
  const [composing, setComposing] = useState(false);
  const compositionEnd = useRef(initial.compositionEnd);
  const started = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  const query = value.trim();
  // Session-scoped text is literal, even when it starts with @project.
  const scope = within ? undefined : parsePaletteQuery(value, projects);
  const term = scope?.query ?? query;
  const parsedTerm = parseSearchQuery(term);
  const fileRankClauses = parsedTerm.clauses;
  // Keep the wire query intact. Only a trailing space commits the scope pill.
  const prefix = scope && /\s$/.test(scope.prefix) ? scope.prefix : "";
  const typed = prefix ? value.trimStart().slice(prefix.length) : value;
  const unavailable = !!within && (!room || !supportsSession);
  const wantFiles = category === "Files";
  const local = category && !wantFiles;
  const request =
    !local && (term || within) && !unavailable && !composing && !picker ? query : null;

  const activeWs = activeWsId ? workspaces.find((w) => w.id === activeWsId) : undefined;
  const activeProjectId = activeWs?.projectLink?.projectId;

  useEffect(() => {
    setLoadingMoreOffset(null);
    if (!connected || !snapshotReady || request === null) return;
    let sent = false;
    const timer = setTimeout(() => {
      sent = client.searchServer(request, within, wantFiles, activeProjectId);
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
  const { order, activeAsides } = useQuickSwitch(home, workspaces, activeWsId, needs, archivedAt);
  const addSession = (group: string, session: Workspace) =>
    rows.push({ group, key: session.id, session });
  const byScore = (a: Row, b: Row) => (b.score ?? 0) - (a.score ?? 0);
  const choosingProject =
    picker === "project" || (!picker && !within && query.startsWith("@") && !scope?.prefix);
  const authorMatch = !picker && !category ? /(?:^|\s)from:([^\s"]*)$/i.exec(typed) : null;
  const choosingAuthor = authorMatch !== null;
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
    if (parsedTerm.authors.length === 0) {
      for (const p of scope.projects) {
        for (const { issue } of issueEntries(issues[p.id] ?? [])) {
          const fields = [issue.id, p.name, issue.text, ...issue.tags];
          const score = scoreLocalQuery(fields, parsedTerm, fuzzyScore);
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
    }
  } else if (
    picker === "session" ||
    (!picker && !within && !wantFiles && parsedTerm.authors.length === 0)
  ) {
    for (const ws of workspaces) {
      if (scope && !scope.includesSession(ws.projectLink?.projectId)) continue;
      const past = archivedAt(ws) != null;
      if (category === "Archived" && !past) continue;
      if (!category && !picker && past) continue;
      const fields = [ws.name, owner(ws)?.name, ws.git?.branch];
      const score = picker
        ? fuzzyScore(filter, fields)
        : scoreLocalQuery(fields, parsedTerm, fuzzyScore);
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
      seen.set("user", { name: "user", subtitle: "Your messages", active: false });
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
  const filesAligned = results.files === undefined || results.files === wantFiles;
  const waiting =
    request !== null &&
    (results.query !== request ||
      results.scope?.workspaceId !== within?.workspaceId ||
      results.scope?.agentId !== within?.agentId ||
      !filesAligned);
  if (request !== null && !waiting) {
    const grouped = new Map<string, Row[]>();
    for (const hit of results.hits) {
      const isRepoHit = hit.kind === "file" || hit.kind === "code";
      if (wantFiles ? !isRepoHit : isRepoHit) continue;
      if (isRepoHit && parsedTerm.authors.length > 0) continue;
      if (
        parsedTerm.excludes.length > 0 &&
        excludesMatch(`${hit.path ?? ""} ${hit.snippet}`, parsedTerm.excludes)
      )
        continue;
      const group = groups[hit.kind ?? "said"];
      const matches = grouped.get(group) ?? [];
      const fileScore =
        hit.kind === "file" && hit.path ? scoreFileClauses(hit.path, fileRankClauses) : 0;
      matches.push({
        group,
        key: group + "/" + matches.length,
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
  const index = Math.max(
    0,
    rows.findIndex((row) => row.key === selected),
  );
  const currentRow = rows[index];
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

  const availableTabs: readonly (Category | undefined)[] =
    scope?.chats && category !== "Files" && category !== "Issues"
      ? [undefined, "Archived"]
      : [undefined, "Files", "Issues", "Archived"];

  function change(text: string) {
    setValue(text);
    setSelected("");
  }
  function handleInputChange(nextTyped: string) {
    if (!picker && !within && !category) {
      const quick = matchQuickPrefix(nextTyped);
      if (quick?.kind === "picker") {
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
    if ("issue" in row) return onBoard(row.projectId, { kind: "issue", id: row.issue });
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

  const placeholder = picker
    ? `Find a${picker === "agent" ? "n" : ""} ${picker}…`
    : within
      ? `Search in ${room?.name ?? "session"}…  "exact" -skip`
      : category === "Files"
        ? "Files & code…  config.ts  router.ts:42  -test"
        : category === "Issues"
          ? "Filter issues…  compaction  -done"
          : category === "Archived"
            ? `Search archived…  @${sampleProject} -old`
            : prefix
              ? `Search…  from:${sampleAuthor} "exact" -skip`
              : `Search…  @${sampleProject} from:${sampleAuthor} "exact" -skip`;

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
          placeholder={placeholder}
          autoComplete="off"
          aria-expanded="true"
          aria-controls={list}
          aria-activedescendant={active}
          value={picker ? filter : typed}
          onChange={(e) => {
            if (picker) {
              setSelected("");
              setFilter(e.target.value);
            } else if (composing || (e.nativeEvent as InputEvent).isComposing) {
              change(prefix + e.target.value);
            } else handleInputChange(e.target.value);
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(e) => {
            compositionEnd.current = e.timeStamp;
            setComposing(false);
            if (!picker) handleInputChange(e.currentTarget.value);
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
              choose(rows[index]);
            } else if (
              e.key === "ArrowDown" ||
              e.key === "ArrowUp" ||
              (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "n" || e.key === "p"))
            ) {
              e.preventDefault();
              const down = e.key === "ArrowDown" || e.key === "n";
              setSelected(rows[(index + (down ? 1 : -1) + rows.length) % rows.length].key);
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
            {!within && (
              <div className="palette-tabs" role="group" aria-label="Search category">
                {availableTabs.map((tab) => {
                  const tabLabel = tab ?? "All";
                  return (
                    <button
                      type="button"
                      key={tabLabel}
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
        {!home && (
          <span className="palette-count tnum">
            {resultCount}
            {(hasMoreResults || legacyCapped) && "+"}{" "}
            {resultCount === 1 && !hasMoreResults && !legacyCapped ? "result" : "results"}
          </span>
        )}
      </div>
      <div id={list} role="listbox" aria-label="Results" className="palette-list">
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
              aria-busy={"loadMore" in row ? loadingMore : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(row)}
            >
              {"loadMore" in row ? (
                <span className="palette-more-label">
                  {loadingMore ? (
                    <>
                      <span className="palette-spinner" aria-hidden="true" />
                      Loading more…
                    </>
                  ) : (
                    "Show more"
                  )}
                </span>
              ) : "session" in row && home ? (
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
              ) : "fromAuthor" in row ? (
                <>
                  {row.authorAgent ? (
                    <span className="palette-author">
                      <AgentAvatar agent={row.authorAgent} size={22} inline />
                    </span>
                  ) : (
                    <span className="palette-type">Author</span>
                  )}
                  <div className="palette-main">
                    <strong>
                      <span className="clip">from:{row.fromAuthor}</span>
                    </strong>
                    {row.subtitle && <small className="clip">{row.subtitle}</small>}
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
                  ? "Try config.ts or router.ts:42"
                  : home
                    ? "No other sessions"
                    : "No results"}
          </div>
        )}
      </div>
      {showSyntax && (
        <div className="palette-syntax" role="region" aria-label="Search syntax examples">
          <span>
            <code>A B</code> / <code>A AND B</code>
          </span>
          <span>Both</span>
          <span>
            <code>A OR B</code>
          </span>
          <span>Either</span>
          <span>
            <code>"exact phrase"</code>
          </span>
          <span>Exact</span>
          <span>
            <code>-skip</code>
          </span>
          <span>Exclude</span>
          <span>
            <code>@{sampleProject}</code> <code>from:{sampleAuthor}</code> <code>'file</code>{" "}
            <code>s </code>
          </span>
          <span>Scope</span>
        </div>
      )}
      <footer>
        {onWorkspaces && (
          <button type="button" className="btn-inline btn-quiet" onClick={onWorkspaces}>
            <Icon name="sidebar" /> Workspaces
          </button>
        )}
        <span className="palette-keys">
          {!within && (
            <span className="palette-hint">
              <kbd>Tab</kbd>{" "}
              {picker || choosingProject || hasAuthorSuggestion ? "Complete" : "Switch"}
            </span>
          )}
          {canDrillSession && (
            <span className="palette-hint">
              <kbd>→</kbd> Search inside
            </span>
          )}
          <span className="palette-hint">
            <kbd>↑</kbd>
            <kbd>↓</kbd> Move
          </span>
          <span className="palette-hint">
            <kbd>Enter</kbd> {picker ? "Select" : "Open"}
          </span>
        </span>
        <button
          type="button"
          className="btn-inline btn-quiet palette-syntax-toggle"
          aria-label="Search syntax"
          aria-expanded={showSyntax}
          title="Search syntax examples (Ctrl+/)"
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
