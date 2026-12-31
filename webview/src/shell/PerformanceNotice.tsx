import { useEffect, useState, type RefObject } from "react";
import { watchScrollLag } from "../viewport/perfDegrade";

export default function PerformanceNotice({
  scroller,
}: {
  scroller: RefObject<HTMLDivElement | null>;
}) {
  const [restore, setRestore] = useState<(() => void) | null>(null);
  useEffect(() => {
    const watcher = watchScrollLag(scroller.current!, (value) => {
      document.body.toggleAttribute("data-perf-degraded", value);
      setRestore(value ? () => watcher.restore : null);
    });
    return () => {
      watcher.disconnect();
      document.body.removeAttribute("data-perf-degraded");
    };
  }, [scroller]);

  if (!restore) return null;
  return (
    <div className="perf-notice" role="status">
      Performance degraded due to lag
      <button type="button" className="btn-inline" onClick={restore}>
        Restore
      </button>
    </div>
  );
}
