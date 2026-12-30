import { ISSUE_STATES } from "../../../shared/workspace-types";
import { WorkContext } from "./WorkHistory";
import { exitPanel } from "../ui/useExitMotion";
import type { ReactNode } from "react";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { IssueRefContext, ProsePathContext } from "../chat/markdown";
import type { IssueModules, Project } from "../domain/client";
import { FileOpenContext, splitFileRef } from "../ui/fileRef";
import { Icon } from "../ui/Icon";
import {
  isSelectionOverlayTarget,
  requestBoxCapture,
  useBoxCaptureAvailable,
  useManagedPopover,
} from "../ui/selectionOverlay";
import { SegmentedControl } from "../ui/SegmentedControl";
import { useProjectT } from "../ui/i18n/project";
import { recordTelemetry } from "../ui/telemetry";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";
import type { BoardTarget, SessionInfo } from "./board";
import "./BoardPage.css";
import { STATUS_LABEL } from "./ObjectiveDetail";
import { DEFAULT_ISSUE_FILTER } from "./issues";
import { IssueBoard, IssueNav, ISSUE_STATE_LABEL, useIssueBoard } from "./IssuesView";
import { NameInput } from "./NameInput";
import { useDocumentNavigation } from "../documents/useDocumentNavigation";
import { NotesView, reachable } from "./NotesView";
import { ObjectiveBoard, ObjectiveNav, useObjectiveBoard } from "./ObjectiveBoard";
import { useBoardKeyboard } from "./useBoardKeyboard";
export type { SessionInfo } from "./board";

const NO_MODULES: IssueModules = [];

// The project's objectives on a page of their own: areas on the left, the
// objectives as cards or as a dependency graph in the middle, the selected
// one in full on the right, and the archive of finished ones; its issues
// the same way, a switch away. The lead keeps the board up to date.
export const BoardPage = memo(function BoardPage({
  project,
  target,
  epoch,
  sessionId,
  issues = NO_MODULES,
  sessions,
  onClose,
  onOpenSession,
  onRename,
  onArchive,
  onSeal,
  onUnseal,
  onDelete,
}: {
  project: Project;
  target?: BoardTarget;
  epoch?: number;
  sessionId?: string | null;
  issues?: IssueModules;
  sessions: Map<string, SessionInfo>;
  onClose: () => void;
  onOpenSession: (workspaceId: string, messageId?: string) => void;
  onRename: (name: string) => void;
  // File the project away (true) or bring it back (false).
  onArchive?: (archived: boolean) => void;
  onSeal?: () => void;
  onUnseal?: () => void;
  onDelete: () => void;
}) {
  const tr = useProjectT();
  const [mode, setMode] = useState<"objectives" | "issues" | "notes">("objectives");
  const phone = useMedia(PHONE);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const nav = useDocumentNavigation({ path: "" });
  const { reset } = nav;
  // Where the open file was opened from: closing it goes back there.
  const [fileFrom, setFileFrom] = useState<"objectives" | "issues" | null>(null);
  const modeRef = useRef(mode);
  const activate = useCallback((next: typeof mode) => {
    if (modeRef.current === next) return;
    modeRef.current = next;
    recordTelemetry(
      next === "objectives" ? "panel.board" : next === "issues" ? "panel.issues" : "panel.notes",
      "activate",
    );
    setSearchOpen(false);
    setMode(next);
  }, []);
  // The details' scroll when a file was opened from them, to come back to.
  const returnScroll = useRef<number | null>(null);
  const objectiveBoard = useObjectiveBoard(project, () => activate("objectives"), sessionId);
  const issueBoard = useIssueBoard(issues, activate);
  const {
    objectives,
    shown,
    current,
    view,
    setView,
    filter,
    setFilter,
    selected,
    setSelected,
    openObjective,
  } = objectiveBoard;
  const {
    shownIssues,
    currentIssue,
    issueFilter,
    setIssueFilter,
    selectedIssue,
    setSelectedIssue,
    openIssues,
    openIssue,
    issueRefs,
  } = issueBoard;
  const pageRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const detail = mode === "objectives" ? current : mode === "issues" ? currentIssue : null;

  const openRef = useCallback(
    (ref: string) => {
      const from = modeRef.current;
      if (from !== "notes") {
        setFileFrom(from);
        returnScroll.current = pageRef.current?.querySelector(".bp-detail")?.scrollTop ?? null;
      }
      activate("notes");
      reset(splitFileRef(ref));
    },
    [activate, reset],
  );
  const revealGroup = useRef<string | undefined>(undefined);
  const opened = useRef<typeof target>(undefined);
  useLayoutEffect(() => {
    if (!target || opened.current === target) return;
    opened.current = target;
    if (target.kind === "note") openRef(`notes/${target.id}.md`);
    else if (
      target.kind === "objective" ||
      (target.kind === "board" && objectives.some((o) => o.id === target.id))
    )
      openObjective(target.id);
    else if (target.kind === "issue" || (target.kind === "board" && issueBoard.byId.has(target.id)))
      openIssue(target.id);
    else {
      const moduleTarget =
        target.kind === "module" ||
        (target.kind === "board" && issueBoard.modules.some((m) => m.id === target.id));
      const module = moduleTarget
        ? target.id
        : (target.moduleId ??
          issueBoard.modules.find((m) => m.groups.some((g) => g.id === target.id))?.id);
      if (!module) return;
      activate("issues");
      setSelectedIssue(null);
      revealGroup.current = moduleTarget ? undefined : target.id;
      setIssueFilter({ ...DEFAULT_ISSUE_FILTER, module, states: [...ISSUE_STATES] });
    }
  }, [
    target,
    openRef,
    objectives,
    openObjective,
    issueBoard.byId,
    issueBoard.modules,
    openIssue,
    activate,
    setIssueFilter,
    setSelectedIssue,
  ]);
  const closeFile = () => {
    reset({ path: "" });
    if (fileFrom) activate(fileFrom);
    else returnScroll.current = null;
    setFileFrom(null);
  };
  useLayoutEffect(() => {
    const detail = pageRef.current?.querySelector(".bp-detail");
    if (mode === "notes" || returnScroll.current === null || !detail) return;
    detail.scrollTop = returnScroll.current;
    returnScroll.current = null;
  }, [mode]);
  const choose = (m: typeof mode) => {
    setFileFrom(null);
    returnScroll.current = null;
    activate(m);
  };
  const sealed = project.status === "sealed";
  const accept = useCallback((path: string) => reachable(path, project.root), [project.root]);
  // Around the details and the notes: the issues and the files their text
  // names link.
  const links = (children: ReactNode) => (
    <IssueRefContext.Provider value={issueRefs}>
      <FileOpenContext.Provider value={openRef}>
        <ProsePathContext.Provider value={accept}>{children}</ProsePathContext.Provider>
      </FileOpenContext.Provider>
    </IssueRefContext.Provider>
  );

  const showIssues = mode === "issues";
  const showNotes = mode === "notes";
  const search = showIssues ? issueFilter.search : filter.search;
  const searching = searchOpen || !!search;
  const searchLabel = showIssues ? "Search issues" : "Search objectives";
  const setSearch = (search: string) => {
    if (showIssues) setIssueFilter((f) => ({ ...f, search }));
    else setFilter((f) => ({ ...f, search }));
  };
  const canBoxCapture = useBoxCaptureAvailable();
  useBoardKeyboard(pageRef, (target) => {
    if (showNotes) {
      if (nav.current.target.path) closeFile();
      else onClose();
    } else if (target === searchRef.current && search) {
      setSearch("");
    } else if (phone && searching && target === searchRef.current) {
      setSearchOpen(false);
      searchTrigger.current?.focus();
    } else if (showIssues ? selectedIssue : selected) {
      if (showIssues) setSelectedIssue(null);
      else setSelected(null);
    } else {
      onClose();
    }
  });

  // A new view starts at its top-left, unless it opens on a selection: the
  // list (whose effects run first) has brought that into view.
  const opensOn = useRef(false);
  opensOn.current =
    mode === "issues"
      ? shownIssues.some((e) => e.issue.id === selectedIssue)
      : shown.some((o) => o.id === selected);
  useEffect(() => {
    if (mode === "issues" && issueFilter.module && revealGroup.current) {
      const heading = [
        ...(mainRef.current?.querySelectorAll<HTMLElement>("[data-group]") ?? []),
      ].find((el) => el.dataset.group === revealGroup.current);
      revealGroup.current = undefined;
      heading?.focus();
      heading?.scrollIntoView?.({ block: "center" });
    } else if (!opensOn.current) mainRef.current?.scrollTo?.(0, 0);
  }, [mode, view, filter.archive, issueFilter]);

  const viewPicker = mode === "objectives" && (
    <SegmentedControl
      className="bp-view"
      label={tr("viewGroupLabel")}
      value={view}
      onChange={setView}
      options={[
        { value: "list", label: tr("viewList") },
        { value: "graph", label: tr("viewDependencies") },
      ]}
    />
  );
  const filters = showIssues ? (
    <IssueNav
      modules={issueBoard.modules}
      entries={issueBoard.ranked}
      filter={issueFilter}
      onFilter={setIssueFilter}
    />
  ) : (
    <ObjectiveNav state={objectiveBoard} />
  );
  const summaryParts = showIssues
    ? [
        issueFilter.module,
        statusSummary(issueFilter.states, DEFAULT_ISSUE_FILTER.states, ISSUE_STATE_LABEL),
        ...issueFilter.evidence,
        ...issueFilter.tags,
      ]
    : [
        filter.area,
        filter.archive
          ? "Archive"
          : statusSummary(filter.statuses, ["active", "later"], STATUS_LABEL),
        !filter.archive && view === "graph" && "Dependencies",
      ];
  const summary = phone && !showNotes ? summaryParts.filter(Boolean).join(" · ") : "";

  return (
    <div ref={exitPanel} className="board-overlay" onClick={onClose}>
      <div
        ref={pageRef}
        className={`board-page${detail ? " has-detail" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={
          mode === "objectives"
            ? tr("boardDialogLabel", { name: project.name })
            : mode === "issues"
              ? tr("issuesDialogLabel", { name: project.name })
              : tr("notesDialogLabel", { name: project.name })
        }
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <header className={`bp-head bp-head-grid${showNotes ? " no-search" : ""}`}>
          <div className="bp-head-nav">
            <ProjectName name={project.name} onRename={onRename} readOnly={sealed} />
            {summary && (
              <span className="bp-summary clip" title={summary}>
                {summary}
              </span>
            )}
          </div>
          <div className="bp-head-main">
            <SegmentedControl
              className="bp-modes"
              label={tr("showGroupLabel")}
              value={mode}
              onChange={choose}
              options={[
                { value: "objectives", label: tr("tabObjectives") },
                {
                  value: "issues",
                  label: (
                    <>
                      {tr("tabIssues")}
                      {openIssues > 0 && <span className="bp-count">{openIssues}</span>}
                    </>
                  ),
                },
                { value: "notes", label: tr("tabNotes") },
              ]}
            />
            {phone && !showNotes && (
              <>
                <button
                  ref={searchTrigger}
                  className="side-panel-btn bp-search-toggle"
                  type="button"
                  aria-expanded={searching}
                  aria-label={searching ? "Close search" : searchLabel}
                  title={searching ? "Close search" : searchLabel}
                  onClick={() => {
                    if (searching) setSearch("");
                    setSearchOpen(!searching);
                  }}
                >
                  <Icon name={searching ? "close" : "search"} />
                </button>
                <MobileFilters key={mode} active={!!summary}>
                  {viewPicker}
                  {filters}
                </MobileFilters>
              </>
            )}
            {!showNotes && (!phone || searching) && (
              <input
                ref={searchRef}
                autoFocus={phone && searchOpen}
                className="bp-search"
                type="search"
                placeholder={
                  showIssues ? tr("searchIssuesPlaceholder") : tr("searchObjectivesPlaceholder")
                }
                value={search}
                onChange={(e) => {
                  if (phone) setSearchOpen(true);
                  setSearch(e.target.value);
                }}
              />
            )}
          </div>
          <div className="bp-head-right">
            {!phone && viewPicker}
            {sealed && (
              <span
                className="bp-sealed sealed-badge sealed-badge-pill"
                title={project.sealedReason ?? undefined}
              >
                {tr("sealedBadge")}
              </span>
            )}
            <div className="bp-head-actions">
              <ProjectActionsMenu
                archived={Boolean(project.archivedAt)}
                onArchive={sealed ? undefined : onArchive}
                onSeal={sealed ? undefined : onSeal}
                onUnseal={sealed ? onUnseal : undefined}
                onDelete={onDelete}
              />
              {canBoxCapture && (
                <button
                  type="button"
                  className="side-panel-btn bp-box"
                  data-box-capture-trigger=""
                  aria-label="Box select"
                  title="Select a region to attach to chat"
                  onClick={() => requestBoxCapture()}
                >
                  <Icon name="box" />
                </button>
              )}
              <button
                type="button"
                className="side-panel-btn bp-close"
                aria-label="Close"
                title="Close"
                onClick={onClose}
              >
                <Icon name="close" />
              </button>
            </div>
          </div>
        </header>

        <WorkContext.Provider value={{ project, epoch, sessions, open: onOpenSession }}>
          {showNotes ? (
            links(
              <NotesView
                project={project.id}
                nav={nav}
                onOpen={(path) => {
                  setFileFrom(null);
                  returnScroll.current = null;
                  if (nav.current.target.path) nav.navigate({ path });
                  else reset({ path });
                }}
                onClose={closeFile}
              />,
            )
          ) : showIssues ? (
            <IssueBoard
              state={issueBoard}
              objectives={objectives}
              mainRef={mainRef}
              links={links}
              openObjective={openObjective}
            >
              {!phone && filters}
            </IssueBoard>
          ) : (
            <ObjectiveBoard
              project={project}
              state={objectiveBoard}
              sessions={sessions}
              byObjective={issueBoard.byObjective}
              mainRef={mainRef}
              links={links}
              onOpenSession={onOpenSession}
              onOpenIssue={openIssue}
            >
              {!phone && filters}
            </ObjectiveBoard>
          )}
        </WorkContext.Provider>
      </div>
    </div>
  );
});

function statusSummary<T extends string>(picked: T[], defaults: T[], labels: Record<T, string>) {
  if (picked.length === defaults.length && defaults.every((s) => picked.includes(s))) return "";
  return picked.map((s) => labels[s]).join(", ") || "No statuses";
}

function MobileFilters({ active, children }: { active: boolean; children: ReactNode }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const sync = useManagedPopover(panel, trigger, { restoreFocusOnEscape: true });
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`side-panel-btn bp-filter-toggle${active ? " active" : ""}`}
        popoverTarget={id}
        aria-label="Filters"
        title="Filters"
      >
        <Icon name="filter" />
      </button>
      <div
        id={id}
        ref={panel}
        popover="manual"
        data-popover-surface=""
        className="bp-filter-menu"
        onBeforeToggle={(e) => sync(e.newState === "open")}
        onToggle={(e) => {
          if (e.newState === "open")
            e.currentTarget
              .querySelector<HTMLElement>(".bp-view button, .bp-statuses button:enabled")
              ?.focus({ preventScroll: true });
        }}
      >
        {children}
      </div>
    </>
  );
}

function ProjectActionsMenu({
  archived,
  onArchive,
  onSeal,
  onUnseal,
  onDelete,
}: {
  archived: boolean;
  onArchive?: (archived: boolean) => void;
  onSeal?: () => void;
  onUnseal?: () => void;
  onDelete: () => void;
}) {
  const tr = useProjectT();
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const syncManagedPopover = useManagedPopover(list, trigger, { restoreFocusOnEscape: true });
  const choose = (action: () => void) => {
    list.current?.hidePopover?.();
    // Return focus to the visible trigger before opening any confirmation modal.
    trigger.current?.focus({ preventScroll: true });
    action();
  };
  return (
    <div
      className="bp-menu-wrap"
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget) &&
          !isSelectionOverlayTarget(event.relatedTarget)
        ) {
          list.current?.hidePopover?.();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="side-panel-btn bp-menu-trigger"
        popoverTarget={id}
        aria-label={tr("projectActionsLabel")}
        title="Project actions"
        aria-expanded={open}
      >
        <Icon name="pending" />
      </button>
      <div
        id={id}
        ref={list}
        popover="manual"
        data-popover-surface=""
        className="bp-action-list"
        role="group"
        aria-label="Project actions"
        inert={!open}
        onToggle={(event) => {
          const visible = event.newState === "open";
          if (list.current) list.current.inert = !visible;
          syncManagedPopover(visible);
          setOpen(visible);
          if (visible) list.current?.querySelector("button")?.focus({ preventScroll: true });
        }}
      >
        {onArchive && (
          <button type="button" onClick={() => choose(() => onArchive(!archived))}>
            <Icon name="archive" />
            <span>{archived ? tr("restoreProject") : tr("archiveProject")}</span>
          </button>
        )}
        {onSeal && (
          <button type="button" className="bp-action-seal" onClick={() => choose(onSeal)}>
            <Icon name="alert" />
            <span>{tr("sealProject")}</span>
          </button>
        )}
        {onUnseal && (
          <button type="button" onClick={() => choose(onUnseal)}>
            <Icon name="undo" />
            <span>Unseal project</span>
          </button>
        )}
        <button type="button" className="bp-action-delete" onClick={() => choose(onDelete)}>
          <Icon name="trash" />
          <span>{tr("deleteProject")}</span>
        </button>
      </div>
    </div>
  );
}

function ProjectName({
  name,
  onRename,
  readOnly = false,
}: {
  name: string;
  onRename: (name: string) => void;
  readOnly?: boolean;
}) {
  const tr = useProjectT();
  const [editing, setEditing] = useState(false);
  if (readOnly) return <span className="bp-name">{name}</span>;
  return (
    <span className={`bp-name-slot${editing ? " is-editing" : ""}`}>
      <button
        className="bp-name"
        title={tr("renameTitle")}
        tabIndex={editing ? -1 : undefined}
        onClick={() => setEditing(true)}
      >
        {name}
      </button>
      {editing && (
        <NameInput
          name={name}
          label={tr("projectNameLabel")}
          className="bp-name-input"
          onDone={(renamed) => {
            setEditing(false);
            if (renamed) onRename(renamed);
          }}
        />
      )}
    </span>
  );
}
