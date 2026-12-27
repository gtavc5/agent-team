import { Fragment, lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import type { SearchHit, Workspace } from "../domain/client";
import {
  useConnectionStatus,
  useProjects,
  useServerClient,
  useServerSelector,
  useWorkspaces,
} from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { isImeKeyEvent } from "../ui/ime";
import { recordTelemetry } from "../ui/telemetry";
import { AgentAvatar } from "../workspace/avatar";
import { DialogFrame } from "../workspace/DialogFrame";
import "./palette.css";

const Snippet = lazy(() => import("./Snippet"));

interface Props {
  activeWsId: string | null;
  onClose: () => void;
  onPeek: (wsId: string) => void;
  onJump: (wsId: string, msgId: string, query: string) => void;
  onFile: (wsId: string, path: string, line?: number) => void;
  onBoard: (projectId: string, kind: "board" | "note", targetId?: string) => void;
}

type Row = { group: string; key: string } & (
  { session: Workspace } | { scope: string; name: string } | { hit: SearchHit }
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

export function CommandPalette({ activeWsId, onClose, onPeek, onJump, onFile, onBoard }: Props) {
  const client = useServerClient();
  const workspaces = useWorkspaces();
  const projects = useProjects();
  const recent = useServerSelector((s) => s.uiPrefs?.recentWsIds);
  const results = useServerSelector((s) => s.searchResults);
  const { connected, connectionEpoch } = useConnectionStatus();
  const [value, setValue] = useState("");
  const [selected, setSelected] = useState("");
  const [composing, setComposing] = useState(false);
  const compositionEnd = useRef(-Infinity);
  const started = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  const query = value.trim();
  const scope = /^@(?:"([^"]+)"|(\S+))(?:\s+|$)/.exec(query);
  const name = (scope?.[1] ?? scope?.[2])?.toLowerCase();
  const project =
    name && projects.find((p) => p.id.toLowerCase() === name || p.name.toLowerCase() === name);
  const chats = name === "chats";
  const scoped = !!project || chats;
  const term = scoped && scope ? query.slice(scope[0].length) : query;
  const request = term && !composing ? query : "";

  useEffect(() => {
    if (!connected || !request) return;
    let sent = false;
    const timer = setTimeout(() => {
      sent = client.searchServer(request);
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
  }, [client, request, connected, connectionEpoch]);

  const rows: Row[] = [];
  const byProject = new Map(projects.map((p) => [p.id, p]));
  const owner = (w: Workspace) => w.projectLink && byProject.get(w.projectLink.projectId);
  const archived = (w: Workspace) => w.archivedAt != null || owner(w)?.archivedAt != null;
  const addSession = (group: string, session: Workspace) =>
    rows.push({ group, key: session.id, session });
  if (!query) {
    const byId = new Map(workspaces.map((w) => [w.id, w]));
    const seen = new Set([activeWsId]);
    for (const id of recent ?? []) {
      const ws = byId.get(id);
      if (ws && !seen.has(id)) addSession("Recent", ws);
      seen.add(id);
    }
    for (const ws of workspaces) {
      if (!seen.has(ws.id) && !archived(ws)) addSession("Other live sessions", ws);
    }
  } else {
    const terms = term.toLowerCase().split(/\s+/);
    for (const ws of workspaces) {
      if (chats ? ws.projectLink : project && ws.projectLink?.projectId !== project.id) continue;
      const text = `${ws.name} ${ws.git?.branch ?? ""}`.toLowerCase();
      if (terms.every((word) => text.includes(word))) addSession("Sessions", ws);
    }
  }
  if (!query || (query.startsWith("@") && !scoped)) {
    const filter = query.slice(1).replaceAll('"', "").toLowerCase();
    for (const p of projects) {
      if (!p.name.toLowerCase().includes(filter)) continue;
      const token =
        /"/.test(p.name) || p.name.toLowerCase() === "chats"
          ? p.id
          : /\s/.test(p.name)
            ? `"${p.name}"`
            : p.name;
      rows.push({ group: "Projects", key: p.id, name: p.name, scope: `@${token}` });
    }
    if ("chats".includes(filter))
      rows.push({ group: "Projects", key: "chats", name: "chats", scope: "@chats" });
  }
  const waiting = request && results.query !== request;
  if (request && !waiting) {
    for (const [i, hit] of results.hits.entries()) {
      rows.push({ group: groups[hit.kind ?? "said"], key: `result-${i}`, hit });
    }
  }
  const index = Math.max(
    0,
    rows.findIndex((row) => row.key === selected),
  );
  const active = rows.length ? `${list}-${index}` : undefined;
  useEffect(() => {
    if (active) document.getElementById(active)?.scrollIntoView?.({ block: "nearest" });
  }, [active, query]);

  function change(text: string) {
    setValue(text);
    setSelected("");
  }
  function choose(row: Row) {
    if ("scope" in row) {
      change(`${row.scope} `);
      input.current?.focus();
      return;
    }
    onClose();
    if ("session" in row) return onPeek(row.session.id);
    const { workspaceId, path, line, kind, projectId, targetId, messageId } = row.hit;
    if (path && (kind === "file" || kind === "code")) return onFile(workspaceId, path, line);
    if (projectId && (kind === "board" || kind === "note"))
      return onBoard(projectId, kind, targetId);
    onJump(workspaceId, messageId, term);
  }

  return (
    <DialogFrame
      title="Command palette"
      className="palette"
      overlayClass="palette-overlay"
      onClose={onClose}
    >
      <div className="palette-input">
        <Icon name="search" />
        <input
          ref={input}
          data-dialog-focus
          role="combobox"
          aria-label="Sessions, files, code…"
          placeholder="Sessions, files, code…"
          autoComplete="off"
          aria-expanded="true"
          aria-controls={list}
          aria-activedescendant={active}
          value={value}
          onChange={(e) => change(e.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(e) => {
            compositionEnd.current = e.timeStamp;
            setComposing(false);
            change(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (!rows.length || isImeKeyEvent(e, composing, compositionEnd.current)) return;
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
          className="btn-inline icon-btn"
          aria-label="Close palette"
          title="Close palette"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <div id={list} role="listbox" aria-label="Results" className="palette-list">
        {rows.map((row, i) => (
          <Fragment key={row.key}>
            {rows[i - 1]?.group !== row.group && (
              <div role="presentation" className="palette-group">
                {row.group}
              </div>
            )}
            <div
              id={`${list}-${i}`}
              className="palette-row"
              role="option"
              aria-selected={i === index}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(row)}
            >
              {"session" in row ? (
                <>
                  {row.session.agents[0] ? (
                    <AgentAvatar agent={row.session.agents[0]} size={22} />
                  ) : (
                    <Icon name="agents" />
                  )}
                  <span className="clip">{row.session.name}</span>
                  <small className="clip">
                    {[owner(row.session)?.name, row.session.git?.branch]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                  {archived(row.session) && <small>Archived</small>}
                </>
              ) : "scope" in row ? (
                <>
                  <Icon name="folder" />
                  <span className="clip">@{row.name}</span>
                </>
              ) : (
                <Hit hit={row.hit} />
              )}
            </div>
          </Fragment>
        ))}
        {(waiting || !rows.length) && (
          <div className="palette-group" role="status">
            {waiting ? (connected ? "Searching…" : "Offline") : "No results"}
          </div>
        )}
      </div>
    </DialogFrame>
  );
}

function Hit({ hit }: { hit: SearchHit }) {
  const { path, line, snippet, kind, workspaceName, timestamp } = hit;
  const location = path && `${path}${line ? `:${line}` : ""}`;
  return (
    <div className="palette-hit">
      <small className="clip">
        {workspaceName}
        {location && kind !== "file" && ` · ${location}`}
        {timestamp > 0 && ` · ${new Date(timestamp).toLocaleDateString()}`}
      </small>
      <div className="clip">
        {kind === "file" ? (
          location
        ) : kind === "code" ? (
          snippet
        ) : (
          <Suspense fallback={snippet}>
            <Snippet text={snippet} />
          </Suspense>
        )}
      </div>
    </div>
  );
}
