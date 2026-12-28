import { memo, useState } from "react";
import type { Workspace } from "../domain/client";
import { formatRelative } from "../ui/format";
import { sessionFields } from "../workspace/agents";
import { scoreLocalQuery } from "../ui/localSearch";
import { parseSearchQuery } from "../../../shared/search-query";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { AgentAvatar } from "../workspace/avatar";
import type { groupWorkspaces, WorkspaceGroup } from "./groups";

export interface ArchiveActions {
  onPeek: (wsId: string) => void;
  onRestore: (wsId: string) => void;
  onPurgeArchived: (projectId: string | null) => void;
  onRestoreProject?: (projectId: string) => void;
}

const tabs = ["All", "Projects", "Sessions", "Chats"].map((label) => ({ value: label, label }));

function ArchiveContents({
  groups,
  archived,
  owners,
  p,
  now = Date.now(),
}: ReturnType<typeof groupWorkspaces> & { p: ArchiveActions; now?: number }) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("All");
  const parsed = parseSearchQuery(query);
  const all = tab === "All";
  const owner = (ws: Workspace) => ws.projectLink && owners.get(ws.projectLink.projectId);
  const projects = groups
    .flatMap((g) => {
      if (g.project.archivedAt == null) return [];
      const score = scoreLocalQuery(parsed, [g.project.name]);
      return score === null ? [] : [{ g, score, at: g.project.archivedAt }];
    })
    .sort((a, b) => b.score - a.score || b.at - a.at)
    .map(({ g }) => g);
  // groupWorkspaces already supplies newest first, preserved for tied scores.
  const matches = archived
    .flatMap((ws) => {
      const score = scoreLocalQuery(parsed, sessionFields(ws, owner(ws)?.name));
      return score === null ? [] : [{ ws, score }];
    })
    .sort((a, b) => b.score - a.score);
  const chats: Workspace[] = [];
  const sessions: Workspace[] = [];
  for (const { ws } of matches) (owner(ws) ? sessions : chats).push(ws);
  const recent = all && sessions.length > 3;
  const sections = [
    { tab: "Projects", title: "Archived projects", rows: projects },
    { tab: "Chats", title: "Archived chats", rows: chats },
    {
      tab: "Sessions",
      title: all ? "Recent archived sessions" : "All archived sessions",
      rows: recent ? sessions.slice(0, 3) : sessions,
    },
  ].filter((section) => (all || tab === section.tab) && section.rows.length);

  function row(item: WorkspaceGroup | Workspace) {
    const isProject = "lead" in item;
    const ws = isProject ? item.lead : item;
    const project = isProject ? item.project : owner(item);
    const { id, name, archivedAt } = isProject ? item.project : item;
    const agents = ws?.agents ?? [];
    const detail = isProject
      ? item.project.root || "No repo"
      : (project?.name ?? (agents.map((a) => a.name).join(" + ") || "Chat"));
    return (
      <div key={id} className="archive-row">
        <button
          type="button"
          data-leave-shelf
          aria-label={isProject ? name : `Open archived ${name}`}
          disabled={!ws}
          title={name + " · " + (isProject ? detail : ws?.cwd)}
          onClick={() => ws && p.onPeek(ws.id)}
        >
          <span className="ws-avatars">
            {agents.length ? (
              agents.slice(0, 3).map((a) => <AgentAvatar key={a.id} agent={a} inline size={18} />)
            ) : (
              <Icon name="folder" />
            )}
          </span>
          <span className="archive-info">
            <span className="clip">{isProject ? <strong>{name}</strong> : name}</span>
            <small>
              <span className="clip">{detail}</span>
              {archivedAt != null && ` · ${formatRelative(archivedAt, now)}`}
            </small>
          </span>
        </button>
        {project?.status === "sealed" ? (
          <span className="sealed-badge" title={project.sealedReason ?? undefined}>
            Sealed
          </span>
        ) : (
          <button
            type="button"
            className="btn-inline icon-btn"
            aria-label={`Restore ${name}`}
            title={`Restore ${name}`}
            onClick={() => (isProject ? p.onRestoreProject?.(id) : p.onRestore(id))}
          >
            <Icon name="undo" />
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      className="archive-content"
      onClick={(e) => {
        if ((e.target as Element).closest("[data-leave-shelf]"))
          e.currentTarget.closest("section")?.hidePopover();
      }}
    >
      <label className="archive-filter">
        <Icon name="search" />
        <input
          type="search"
          aria-label="Filter archive"
          placeholder="Filter archive…"
          autoComplete="off"
          autoFocus={window.matchMedia("(hover: hover)").matches}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <SegmentedControl
        className="archive-tabs"
        label="Archive type"
        options={tabs}
        value={tab}
        onChange={setTab}
      />
      <div key={tab} className="archive-entries">
        {sections.map((section) => (
          <div key={section.tab}>
            <h3>
              {section.title} ({section.rows.length})
              {section.tab === "Sessions" && recent && (
                <button type="button" onClick={() => setTab("Sessions")}>
                  See all {sessions.length}
                </button>
              )}
            </h3>
            {section.rows.map(row)}
          </div>
        ))}
        {!sections.length && <p>No matches</p>}
      </div>
      {chats.length > 0 && (all || tab === "Chats") && (
        <button
          type="button"
          className="btn-inline btn-quiet"
          data-leave-shelf
          title="Delete the archived workspaces that belong to no project"
          onClick={() => p.onPurgeArchived(null)}
        >
          Clear archived chats
        </button>
      )}
    </div>
  );
}

// Sidebar rebuilds groups on live message updates. Only archived rows, their
// owners and the project leads shown here can affect this open shelf.
export default memo(
  ArchiveContents,
  (a, b) =>
    a.now === b.now &&
    a.p.onPeek === b.p.onPeek &&
    a.p.onRestore === b.p.onRestore &&
    a.p.onRestoreProject === b.p.onRestoreProject &&
    a.p.onPurgeArchived === b.p.onPurgeArchived &&
    a.archived.length === b.archived.length &&
    a.archived.every((ws, i) => ws === b.archived[i]) &&
    a.groups.length === b.groups.length &&
    a.groups.every(
      ({ project, lead }, i) =>
        project === b.groups[i].project &&
        (project.archivedAt == null || lead === b.groups[i].lead),
    ),
);
