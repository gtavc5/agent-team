import { useLayoutEffect, useState } from "react";
import { Icon } from "../ui/Icon";
import { RollingText } from "../ui/RollingText";

export function ColdHistoryHint() {
  const [show, setShow] = useState(false);
  useLayoutEffect(() => {
    const timer = setTimeout(() => setShow(true), 120);
    return () => clearTimeout(timer);
  }, []);
  return show ? (
    <HistoryHint hasMore={false} loading={false} loaded={false} count={0} reveal />
  ) : null;
}

// Top-of-list status for paginated history: what is happening while older
// messages load, and where the conversation begins.
export function HistoryHint({
  hasMore,
  loading,
  loaded,
  count,
  reveal = false,
}: {
  hasMore: boolean;
  loading: boolean;
  loaded: boolean;
  count: number;
  reveal?: boolean;
}) {
  if (!loaded) {
    return (
      <div className={`history-hint history-loading${reveal ? " history-cold-reveal" : ""}`}>
        <span className="spinner" /> Loading conversation…
      </div>
    );
  }
  if (loading) {
    return (
      <div className="history-hint history-loading">
        <span className="spinner" /> Loading older messages…
      </div>
    );
  }
  if (hasMore) return <div className="history-hint">Scroll up for older messages</div>;
  if (count > 0) return <div className="history-hint history-start">Beginning of conversation</div>;
  return null;
}

// Bottom-of-list status while viewing a detached historical window.
export function HistoryNewerHint({ hasNewer, loading }: { hasNewer: boolean; loading: boolean }) {
  if (!hasNewer) return null;
  if (loading) {
    return (
      <div className="history-hint history-loading">
        <span className="spinner" /> Loading newer messages…
      </div>
    );
  }
  return <div className="history-hint">Scroll down for newer messages</div>;
}

// Floating frosted progress pill during remote history jumps, revealed only
// after a brief delay so instant jumps never flash.
export function JumpLoadingHint({
  label,
  loaded,
  around,
  onCancel,
}: {
  label?: string;
  loaded: number;
  around: boolean;
  onCancel: () => void;
}) {
  const [show, setShow] = useState(false);
  useLayoutEffect(() => {
    const timer = setTimeout(() => setShow(true), 120);
    return () => clearTimeout(timer);
  }, []);
  if (!show) return null;
  const counter = around ? label : String(loaded);
  return (
    <div className="jump-loading-pill" role="status" aria-live="polite">
      <span className="spinner" />
      <span>Loading</span>
      {counter && (
        <span className="tnum jump-loading-count">
          <RollingText value={counter} />
        </span>
      )}
      <button
        type="button"
        className="btn-inline icon-btn"
        aria-label="Cancel history jump"
        title="Cancel"
        onClick={onCancel}
      >
        <Icon name="close" />
      </button>
    </div>
  );
}
