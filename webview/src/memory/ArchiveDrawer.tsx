import { useEffect, useRef, useState, type RefObject } from "react";
import type { MemoryCard } from "../../../shared/memory";
import { Icon } from "../ui/Icon";
import { exitPanel } from "../ui/useExitMotion";
import { fetchMemoryCards, restoreMemoryCard, exportMemoryJsonl } from "./api";
import {
  cardHeadline,
  cardDate,
  ProjectScope,
  ErrorBanner,
  PanelButton,
  PanelIconButton,
  BrowserNote,
} from "./primitives";
import "./ArchiveDrawer.css";

function ExportButton({ status, compact }: { status: "all" | "active"; compact?: boolean }) {
  const label = `Export ${status}${compact ? "" : " JSONL"}`;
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
      {compact ? (
        <PanelIconButton
          icon="download"
          label={label}
          disabled={busy}
          onClick={() => void download()}
        />
      ) : (
        <PanelButton
          icon="download"
          aria-label={label}
          title={label}
          disabled={busy}
          onClick={() => void download()}
        >
          {status === "active" ? "Export active" : "Export all"}
        </PanelButton>
      )}
      {message && (
        <span role="status" className="mem-muted">
          {message}
        </span>
      )}
    </>
  );
}
export function ArchiveActions({
  toggleRef,
  open,
  onToggle,
}: {
  toggleRef: RefObject<HTMLButtonElement | null>;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <span className="mem-archive-actions">
      <button
        type="button"
        ref={toggleRef}
        className="panel-btn icon-btn mem-archive-toggle"
        aria-label="Archive"
        title="Inactive cards"
        aria-expanded={open}
        onClick={onToggle}
      >
        <Icon name="archive" />
        <Icon name="chevron" className="mem-caret" />
      </button>
      <ExportButton status="active" compact />
    </span>
  );
}
const filters = { all: "All inactive", archived: "Archived", superseded: "Superseded" };
type Filter = keyof typeof filters;
type InactiveActions = {
  refreshVersion: number | null;
  onRestored: () => void;
  mutationPending: boolean;
  onRequestDelete: (card: MemoryCard, opener: HTMLButtonElement, removeRow: () => void) => void;
  deleteError?: { id: string; message: string };
};

function InactiveList({
  status,
  refreshVersion,
  onRestored,
  mutationPending,
  onRequestDelete,
  deleteError,
}: InactiveActions & { status: Exclude<Filter, "all"> }) {
  const [page, setPage] = useState<{ cards: MemoryCard[]; total: number }>();
  const rows = page?.cards ?? [];
  const total = page?.total;
  const heading = useRef<HTMLHeadingElement>(null);
  const [retry, setRetry] = useState(0);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const limit = 20;
  useEffect(() => {
    if (refreshVersion === null) return;
    const controller = new AbortController();
    setError("");
    fetchMemoryCards({ status, limit, offset }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (offset && offset >= result.total) {
          setOffset(Math.max(0, Math.ceil(result.total / limit) - 1) * limit);
          return;
        }
        setPage(result);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(String(e));
      });
    return () => controller.abort();
  }, [status, offset, refreshVersion, retry]);
  function removeRow(id: string) {
    setPage((current) =>
      current?.cards.some((card) => card.id === id)
        ? { cards: current.cards.filter((card) => card.id !== id), total: current.total - 1 }
        : current,
    );
  }
  async function restore(id: string, opener: HTMLButtonElement) {
    setBusy(true);
    setError("");
    try {
      await restoreMemoryCard(id);
      if (
        opener.isConnected &&
        (document.activeElement === opener || document.activeElement === document.body)
      ) {
        heading.current?.focus();
      }
      removeRow(id);
      onRestored();
    } catch (e) {
      setError(`Could not restore card: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }
  const actionsDisabled = busy || mutationPending || refreshVersion === null;
  return (
    <div className="mem-detail-block mem-inactive-list">
      <h4 ref={heading} tabIndex={-1}>
        {filters[status]}
      </h4>
      {error && (
        <ErrorBanner
          message={error}
          actionLabel="Reload list"
          onAction={() => setRetry((count) => count + 1)}
        />
      )}
      {total === undefined && !error && (
        <BrowserNote role="status">
          {refreshVersion === null ? "Memory is disconnected." : "Loading inactive cards…"}
        </BrowserNote>
      )}
      {total !== undefined && (
        <>
          {rows.length === 0 && <span className="mem-muted">No {status} cards.</span>}
          {rows.map((card) => (
            <article className="mem-sample-row" key={card.id}>
              <div className="mem-job-head">
                <strong>{cardHeadline(card)}</strong>
                <div className="mem-detail-actions">
                  <PanelIconButton
                    icon="undo"
                    label="Restore"
                    description={cardHeadline(card)}
                    title={`Restore ${cardHeadline(card)}`}
                    ariaDisabled={actionsDisabled}
                    onClick={(event) => void restore(card.id, event.currentTarget)}
                  />
                  <PanelIconButton
                    icon="trash"
                    label="Delete permanently"
                    description={cardHeadline(card)}
                    title={`Delete ${cardHeadline(card)} permanently`}
                    danger
                    ariaDisabled={actionsDisabled}
                    onClick={(event) =>
                      onRequestDelete(card, event.currentTarget, () => removeRow(card.id))
                    }
                  />
                </div>
              </div>
              <p className="mem-card-snippet">{card.content}</p>
              <div className="mem-detail-badges">
                <span className="mem-pill">
                  <Icon name={card.status === "archived" ? "archive" : "branch"} />
                  {card.status === "archived"
                    ? "Archived"
                    : `Superseded by ${card.supersededBy ?? "unknown"}`}
                </span>
                <ProjectScope card={card} />
                <span className="mem-muted">{cardDate(card).text}</span>
              </div>
              {deleteError?.id === card.id && <ErrorBanner message={deleteError.message} />}
            </article>
          ))}
          {total > limit && (
            <div className="mem-pager">
              <PanelIconButton
                icon="chevronLeft"
                label="Previous"
                disabled={!offset || actionsDisabled}
                onClick={() => setOffset(offset - limit)}
              />
              <span>
                {offset + 1}–{offset + rows.length} of {total}
              </span>
              <PanelIconButton
                icon="chevron"
                label="Next"
                disabled={offset + limit >= total || actionsDisabled}
                onClick={() => setOffset(offset + limit)}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
export function ArchiveDrawer(actions: InactiveActions) {
  const [filter, setFilter] = useState<Filter>("all");
  return (
    <section
      ref={exitPanel}
      className="mem-surface mem-archive-root mem-reveal"
      aria-label="Inactive cards"
    >
      <p className="mem-footnote">
        Restore protects the card and keeps any replacement active. Undo a whole run in Sleep.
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
            <InactiveList status={status} key={status} {...actions} />
          ),
      )}
      <div className="mem-detail-actions">
        <ExportButton status="active" />
        <ExportButton status="all" />
      </div>
    </section>
  );
}
