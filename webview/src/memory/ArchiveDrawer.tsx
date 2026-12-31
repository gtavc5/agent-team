import { useEffect, useState } from "react";
import type { MemoryCard } from "../../../shared/memory";
import { Icon } from "../ui/Icon";
import { fetchMemoryCards, restoreMemoryCard, exportMemoryJsonl } from "./api";
import { cardHeadline, cardDate, ProjectScope, ErrorBanner, PanelButton } from "./primitives";
import "./ArchiveDrawer.css";

function ExportButton({ status, label }: { status: "all" | "active"; label: string }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function download() {
    setBusy(true);
    setMessage("Preparing export…");
    try {
      const text = await exportMemoryJsonl({ status });
      const link = document.createElement("a");
      link.download = `yaat-memories-${new Date().toISOString().slice(0, 10)}.jsonl`;
      const url = URL.createObjectURL(new Blob([text], { type: "application/x-ndjson" }));
      try {
        link.href = url;
        link.click();
        setMessage("Download started.");
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Export failed.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <PanelButton disabled={busy} onClick={() => void download()}>
        <Icon name="download" />
        <span>{label}</span>
      </PanelButton>
      {message && (
        <span role="status" className="mem-muted">
          {message}
        </span>
      )}
    </>
  );
}
export function ArchiveActions({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <span className="mem-archive-actions">
      <button
        type="button"
        className="panel-btn mem-archive-toggle"
        aria-expanded={open}
        onClick={onToggle}
      >
        <Icon name="archive" />
        <span>Archive</span>
      </button>
      <ExportButton status="active" label="Export active" />
    </span>
  );
}
const filters = { all: "All inactive", archived: "Archived", superseded: "Superseded" };
type Filter = keyof typeof filters;
function InactiveList({
  status,
  refreshVersion,
  onRestored,
}: {
  status: Exclude<Filter, "all">;
  refreshVersion: number;
  onRestored: () => void;
}) {
  const [rows, setRows] = useState<MemoryCard[]>([]);
  const [total, setTotal] = useState<number>();
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const limit = 20;
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    fetchMemoryCards({ status, limit, offset }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (offset && offset >= result.total) {
          setOffset(Math.max(0, Math.ceil(result.total / limit) - 1) * limit);
          return;
        }
        setRows(result.cards);
        setTotal(result.total);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(String(e));
      });
    return () => controller.abort();
  }, [status, offset, refreshVersion]);
  async function restore(id: string) {
    setBusy(true);
    setError("");
    try {
      await restoreMemoryCard(id);
      setRows((prev) => prev.filter((card) => card.id !== id));
      onRestored();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mem-detail-block">
      {error && <ErrorBanner message={error} />}
      {total !== undefined && (
        <>
          {rows.length === 0 && <span className="mem-muted">No {status} cards.</span>}
          {rows.map((card) => (
            <article className="mem-sample-row" key={card.id}>
              <div className="mem-job-head">
                <strong>{cardHeadline(card)}</strong>
                <PanelButton disabled={busy} onClick={() => void restore(card.id)}>
                  <Icon name="undo" />
                  <span>Restore</span>
                </PanelButton>
              </div>
              <p className="mem-card-snippet">{card.content}</p>
              <div className="mem-detail-badges">
                <span className="mem-pill">
                  {card.status === "archived"
                    ? "Archived"
                    : `Superseded by ${card.supersededBy ?? "unknown"}`}
                </span>
                <ProjectScope card={card} />
                <span className="mem-muted">{cardDate(card).text}</span>
              </div>
            </article>
          ))}
          {total > limit && (
            <div className="mem-pager">
              <PanelButton disabled={!offset || busy} onClick={() => setOffset(offset - limit)}>
                Previous
              </PanelButton>
              <span>
                {offset + 1}–{offset + rows.length} of {total}
              </span>
              <PanelButton
                disabled={offset + limit >= total || busy}
                onClick={() => setOffset(offset + limit)}
              >
                Next
              </PanelButton>
            </div>
          )}
        </>
      )}
    </div>
  );
}
export function ArchiveDrawer({
  onRestored,
  refreshVersion,
}: {
  onRestored: () => void;
  refreshVersion: number;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  return (
    <section className="mem-surface mem-archive-root" aria-label="Inactive cards">
      <p className="mem-footnote">
        Restore keeps any replacement active. Undo a whole run in Sleep.
      </p>
      <div className="mem-filter-strip">
        {(Object.keys(filters) as Filter[]).map((value) => (
          <button
            type="button"
            className="mem-chip"
            key={value}
            aria-pressed={value === filter}
            onClick={() => setFilter(value)}
          >
            {filters[value]}
          </button>
        ))}
      </div>
      {(["archived", "superseded"] as const).map(
        (status) =>
          (filter === "all" || filter === status) && (
            <InactiveList
              status={status}
              key={status}
              refreshVersion={refreshVersion}
              onRestored={onRestored}
            />
          ),
      )}
      <div className="mem-detail-actions">
        <ExportButton status="active" label="Export active JSONL" />
        <ExportButton status="all" label="Export all JSONL" />
      </div>
    </section>
  );
}
