import { useProjectT } from "../ui/i18n/project";
import { exitPanel } from "../ui/useExitMotion";
import type { ReactNode } from "react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IssueRefContext, ProsePathContext } from "../chat/markdown";
import type { IssueModules, Project } from "../domain/client";
import { FileOpenContext, splitFileRef, type FileRef } from "../ui/fileRef";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { recordTelemetry } from "../ui/telemetry";
import type { SessionInfo } from "./board";
import "./BoardPage.css";
import { IssueBoard, useIssueBoard } from "./IssuesView";
import { NameInput } from "./NameInput";
import { NotesView, reachable } from "./NotesView";
import { ObjectiveBoard, useObjectiveBoard } from "./ObjectiveBoard";
import { useBoardKeyboard } from "./useBoardKeyboard";
export type { SessionInfo } from "./board";

const NO_MODULES: IssueModules = [];

// The project's objectives on a page of their own: areas on the left, the
// objectives as cards or as a dependency graph in the middle, the selected
// one in full on the right, and the archive of finished ones; its issues
// the same way, a switch away. The lead keeps the board up to date.
export const BoardPage = memo(function BoardPage({
  project,
  issues = NO_MODULES,
  sessions,
  onClose,
  onOpenSession,
  onRename,
  onArchive,
  onSeal,
  onDelete,
}: {
  project: Project;
  issues?: IssueModules;
  sessions: Map<string, SessionInfo>;
  onClose: () => void;
  onOpenSession: (workspaceId: string) => void;
  onRename: (name: string) => void;
  // File the project away (true) or bring it back (false).
  onArchive?: (archived: boolean) => void;
  onSeal?: () => void;
  onDelete: () => void;
}) {
  const tr = useProjectT();
  const [mode, setMode] = useState<"objectives" | "issues" | "notes">("objectives");
  const [noteFile, setNoteFile] = useState<FileRef | null>(null);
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
    setMode(next);
  }, []);
  // The details' scroll when a file was opened from them, to come back to.
  const returnScroll = useRef<number | null>(null);
  const objectiveBoard = useObjectiveBoard(project, () => activate("objectives"));
  const issueBoard = useIssueBoard(issues, activate);
  const {
    objectives,
    shown,
    current,
    view,
    setView,
    filter,
    setFilter,
    counts,
    selected,
    setSelected,
    openObjective,
  } = objectiveBoard;
  const {
    entries,
    shownIssues,
    currentIssue,
    issueFilter,
    setIssueFilter,
    selectedIssue,
    setSelectedIssue,
    openIssues,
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
      setNoteFile(splitFileRef(ref));
    },
    [activate],
  );
  const closeFile = () => {
    setNoteFile(null);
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
  const resolveFile = useCallback((path: string) => setNoteFile((f) => f && { ...f, path }), []);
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
  useBoardKeyboard(pageRef, (target) => {
    if (showNotes) {
      if (noteFile) closeFile();
      else onClose();
    } else if (target === searchRef.current && (showIssues ? issueFilter.search : filter.search)) {
      if (showIssues) setIssueFilter((f) => ({ ...f, search: "" }));
      else setFilter((f) => ({ ...f, search: "" }));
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
    if (!opensOn.current) mainRef.current?.scrollTo?.(0, 0);
  }, [mode, view, filter.archive]);

  return (
    <div ref={exitPanel} className="board-overlay" onClick={onClose}>
      <div
        ref={pageRef}
        className={`board-page${detail ? " has-detail" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={tr(
          showNotes ? "notesDialogLabel" : showIssues ? "issuesDialogLabel" : "boardDialogLabel",
          { name: project.name },
        )}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <header className={`bp-head${showNotes ? " no-search" : ""}`}>
          <ProjectName name={project.name} onRename={onRename} readOnly={sealed} />
          {sealed && (
            <span
              className="bp-sealed sealed-badge sealed-badge-pill"
              title={project.sealedReason ?? undefined}
            >
              {tr("sealedBadge")}
            </span>
          )}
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
          {!showNotes && (
            <span className="bp-summary">
              {showIssues
                ? tr("issuesSummary", {
                    open: entries.filter((e) => e.issue.state === "open").length,
                    decision: entries.filter((e) => e.issue.state === "decision").length,
                    accepted: entries.filter((e) => e.issue.state === "accepted").length,
                  })
                : tr("objectivesSummary", {
                    active: counts.active,
                    later: counts.later,
                    done: counts.done,
                  })}
            </span>
          )}
          {!showNotes && (
            <input
              ref={searchRef}
              className="bp-search"
              type="search"
              placeholder={
                showIssues ? tr("searchIssuesPlaceholder") : tr("searchObjectivesPlaceholder")
              }
              value={showIssues ? issueFilter.search : filter.search}
              onChange={(e) =>
                showIssues
                  ? setIssueFilter((f) => ({ ...f, search: e.target.value }))
                  : setFilter((f) => ({ ...f, search: e.target.value }))
              }
            />
          )}
          {mode === "objectives" && (
            <SegmentedControl
              label={tr("viewGroupLabel")}
              value={view}
              onChange={setView}
              options={[
                { value: "list", label: tr("viewList") },
                { value: "graph", label: tr("viewDependencies") },
              ]}
            />
          )}
          <button
            className="side-panel-btn bp-close"
            aria-label={tr("closeLabel")}
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>

        {showNotes ? (
          links(
            <NotesView
              project={project.id}
              file={noteFile}
              onOpen={(path) => {
                setFileFrom(null);
                returnScroll.current = null;
                setNoteFile({ path });
              }}
              onRef={openRef}
              onResolve={resolveFile}
              onClose={closeFile}
            />,
          )
        ) : showIssues ? (
          <IssueBoard
            issues={issues}
            state={issueBoard}
            objectives={objectives}
            mainRef={mainRef}
            links={links}
            openObjective={openObjective}
          />
        ) : (
          <ObjectiveBoard
            project={project}
            state={objectiveBoard}
            sessions={sessions}
            byObjective={issueBoard.byObjective}
            mainRef={mainRef}
            links={links}
            onOpenSession={onOpenSession}
            onOpenIssue={(id) => issueRefs?.open(id)}
            onArchive={onArchive}
            onSeal={onSeal}
            onDelete={onDelete}
          />
        )}
      </div>
    </div>
  );
});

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
