import { useLayoutEffect, useState } from "react";
import { useT } from "../ui/i18n/chat";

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
  const tr = useT();
  if (!loaded) {
    return (
      <div className={`history-hint history-loading${reveal ? " history-cold-reveal" : ""}`}>
        <span className="spinner" /> {tr("loadingConversation")}
      </div>
    );
  }
  if (loading) {
    return (
      <div className="history-hint history-loading">
        <span className="spinner" /> {tr("loadingOlder")}
      </div>
    );
  }
  if (hasMore) return <div className="history-hint">{tr("olderMessages")}</div>;
  if (count > 0)
    return <div className="history-hint history-start">{tr("beginningConversation")}</div>;
  return null;
}
