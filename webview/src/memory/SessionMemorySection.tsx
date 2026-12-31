import { useEffect, useState } from "react";
import type { MemoryCard, MemoryTraceEntry, SessionMemoryTrace } from "../../../shared/memory";
import { useServerClient } from "../state/serverContext";
import {
  createMemoryCard,
  fetchMemoryCardDetail,
  fetchSessionTrace,
  patchMemoryCard,
  setSessionBlock,
} from "./api";
import { cardHeadline, ErrorBanner, PanelButton, SectionHeader } from "./primitives";
import "./SessionMemorySection.css";

interface SessionMemorySectionProps {
  workspaceId: string;
  agentId: string;
  connected: boolean;
  refreshToken: number;
  refreshVersion: number;
  summaryRevision: number;
  onCardsChanged: () => void;
  onOpenSandbox: () => void;
}

const actionLabels = { injected: "Injected", skipped: "Skipped", revoked: "Revoked" };

function CardActions({
  entry,
  blocked,
  onBlock,
  onCardsChanged,
}: {
  entry: MemoryTraceEntry | MemoryCard;
  blocked: boolean;
  onBlock: (id: string, blocked: boolean) => Promise<void>;
  onCardsChanged: () => void;
}) {
  const id = "cardId" in entry ? entry.cardId : entry.id;
  const [editing, setEditing] = useState<MemoryCard | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function perform(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await operation();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="mem-trace-entry">
      <summary>
        {"action" in entry && <strong>{actionLabels[entry.action]} </strong>}
        {cardHeadline(entry)} <span className="mem-muted">v{entry.version}</span>
        {"reason" in entry && <span className="mem-muted"> · {entry.reason}</span>}
      </summary>
      <div className="mem-trace-body">
        {editing ? (
          <>
            <label>
              Library card v{editing.version}
              <textarea
                className="mem-textarea"
                aria-label="Edit library memory"
                value={draft}
                disabled={busy}
                onChange={(event) => setDraft(event.target.value)}
              />
            </label>
            <div className="mem-detail-actions">
              <PanelButton
                disabled={busy || !draft.trim() || editing.content === draft.trim()}
                onClick={() =>
                  void perform(async () => {
                    const updated = await patchMemoryCard(id, {
                      content: draft.trim(),
                      protected: true,
                      expectedVersion: editing.version,
                    });
                    setEditing(null);
                    setNotice(`Saved v${updated.version} · Protected`);
                    onCardsChanged();
                  })
                }
              >
                Save edit
              </PanelButton>
              <PanelButton
                disabled={busy}
                onClick={() => {
                  setEditing(null);
                  setError("");
                }}
              >
                Cancel
              </PanelButton>
            </div>
          </>
        ) : (
          <>
            <p>{entry.content}</p>
            <div className="mem-detail-actions">
              <PanelButton
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    const current = await fetchMemoryCardDetail(id);
                    setDraft(current.content);
                    setEditing(current);
                  })
                }
              >
                Edit
              </PanelButton>
              <PanelButton
                disabled={busy}
                title="Supersede this version in the global library"
                onClick={() =>
                  void perform(async () => {
                    await patchMemoryCard(id, {
                      status: "superseded",
                      expectedVersion: entry.version,
                    });
                    setNotice("Superseded in library");
                    onCardsChanged();
                  })
                }
              >
                Mark Superseded
              </PanelButton>
              <PanelButton
                disabled={busy}
                onClick={() => void perform(() => onBlock(id, !blocked))}
              >
                {blocked ? "Unblock" : "Session Block"}
              </PanelButton>
            </div>
          </>
        )}
        {error && <ErrorBanner message={error} />}
        {notice && (
          <span role="status" className="mem-muted">
            {notice}
          </span>
        )}
      </div>
    </details>
  );
}

function BlockedCard({
  id,
  title,
  onBlock,
}: {
  id: string;
  title: string;
  onBlock: (id: string, blocked: boolean) => Promise<void>;
}) {
  const [error, setError] = useState("");
  return (
    <div className="mem-detail-actions">
      <span>{title}</span>
      <PanelButton onClick={() => void onBlock(id, false).catch((err) => setError(String(err)))}>
        Unblock
      </PanelButton>
      {error && <ErrorBanner message={error} />}
    </div>
  );
}

function QuickCorrection({ onCardsChanged }: { onCardsChanged: () => void }) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  async function save() {
    setBusy(true);
    setError("");
    try {
      await createMemoryCard({ track: "behavior", content: draft.trim(), protected: true });
      setDraft("");
      setSaved(true);
      onCardsChanged();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="mem-trace-correction">
      <summary>Quick Correction</summary>
      <div className="mem-trace-body">
        <label>
          Add a protected behavior card to the global library
          <textarea
            className="mem-textarea"
            value={draft}
            disabled={busy}
            onChange={(event) => {
              setDraft(event.target.value);
              setSaved(false);
            }}
          />
        </label>
        <div className="mem-detail-actions">
          <PanelButton disabled={busy || !draft.trim()} onClick={() => void save()}>
            Save correction
          </PanelButton>
          {saved && (
            <span role="status" className="mem-muted">
              Added to library
            </span>
          )}
        </div>
        {error && <ErrorBanner message={error} />}
      </div>
    </details>
  );
}

function metric(value: number | null) {
  return value == null ? "—" : value.toLocaleString();
}

export function SessionMemorySection({
  workspaceId,
  agentId,
  connected,
  refreshToken,
  refreshVersion,
  summaryRevision,
  onCardsChanged,
  onOpenSandbox,
}: SessionMemorySectionProps) {
  const client = useServerClient();
  const [trace, setTrace] = useState<SessionMemoryTrace | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision((value) => value + 1);
  useEffect(
    () =>
      client.subscribeMemoryEvents((event) => {
        if (
          event.kind === "trace_changed" &&
          event.workspaceId === workspaceId &&
          event.agentId === agentId
        )
          reload();
      }),
    [client, workspaceId, agentId],
  );
  useEffect(() => {
    if (!agentId) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    void fetchSessionTrace(workspaceId, agentId, signal)
      .then((result) => {
        if (!signal.aborted) setTrace(result);
      })
      .catch((err) => {
        if (!signal.aborted) setError(String(err));
      });
    return () => controller.abort();
  }, [workspaceId, agentId, connected, refreshToken, refreshVersion, summaryRevision, revision]);

  async function onBlock(id: string, blocked: boolean) {
    await setSessionBlock(workspaceId, agentId, id, blocked);
    reload();
  }
  function renderEntry(entry: MemoryCard | MemoryTraceEntry, index: number) {
    const id = "cardId" in entry ? entry.cardId : entry.id;
    return (
      <CardActions
        key={"cardId" in entry ? `${index}:${id}` : id}
        entry={entry}
        blocked={!!trace?.blockedIds.includes(id)}
        onBlock={onBlock}
        onCardsChanged={onCardsChanged}
      />
    );
  }

  return (
    <section className="mem-section mem-session-trace" aria-label="Session memory">
      <SectionHeader
        title="Session Memory"
        trailing={
          <PanelButton onClick={onOpenSandbox} className="btn-quiet">
            Try Sandbox
          </PanelButton>
        }
      />
      {error && <ErrorBanner message={error} actionLabel="Retry" onAction={reload} />}
      {!agentId ? (
        <p className="mem-muted">No agent selected.</p>
      ) : !trace ? (
        !error && <p className="mem-muted">Loading session memory…</p>
      ) : (
        <>
          {trace.unsupported ? (
            <p className="mem-muted">Recall is unavailable for this agent.</p>
          ) : (
            <details>
              <summary>Active Core · {trace.core.length}</summary>
              {trace.core.map(renderEntry)}
            </details>
          )}
          {trace.blockedIds.length > 0 && (
            <details>
              <summary>Blocked in session · {trace.blockedIds.length}</summary>
              {trace.blockedIds.map((id) => (
                <BlockedCard key={id} id={id} title={trace.blockedTitles[id]} onBlock={onBlock} />
              ))}
            </details>
          )}
          {trace.turns.length === 0 && <p className="mem-muted">No turns recorded yet.</p>}
          {trace.turns.map((turn, index) => (
            <details key={turn.id} open={index === 0} className="mem-trace-turn">
              <summary>
                {index === 0 ? "Latest turn" : "Turn"} · {new Date(turn.createdAt).toLocaleString()}
              </summary>
              <div className="mem-trace-metrics mem-muted tnum">
                <span>Stable prefix {metric(turn.stablePrefixBytes)} B</span>
                <span>Cache read {metric(turn.cacheRead)} tokens</span>
                <span>New input {metric(turn.input)} tokens</span>
              </div>
              {turn.vectorFallback && (
                <p className="mem-muted">
                  {turn.vectorFallback === "timeout"
                    ? "Semantic search timed out."
                    : "Semantic search unavailable."}{" "}
                  Used text search.
                </p>
              )}
              {turn.entries.map(renderEntry)}
            </details>
          ))}
        </>
      )}
      <QuickCorrection onCardsChanged={onCardsChanged} />
    </section>
  );
}
