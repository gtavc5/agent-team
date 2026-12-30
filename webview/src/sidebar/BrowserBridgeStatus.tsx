import { useState } from "react";
import { Icon } from "../ui/Icon";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { SidebarPopover } from "./SidebarPopover";
import "./BrowserBridgeStatus.css";

const loadBrowserBridgePanel = () =>
  import("./BrowserBridgePanel").then((module) => ({ default: module.BrowserBridgePanel }));

export function BrowserBridgeStatus({
  connected,
  sidebarOpen,
}: {
  connected: boolean;
  sidebarOpen: boolean;
}) {
  const [refreshKey, setRefreshKey] = useState(0);
  const [loading, setLoading] = useState<"initial" | "refresh" | null>(null);

  return (
    <SidebarPopover
      label="Browser bridge"
      icon="globe"
      sidebarOpen={sidebarOpen}
      className="browser-bridge-popover"
      headerAction={
        <button
          type="button"
          className="browser-bridge-refresh"
          aria-label="Refresh browser bridge status"
          title="Refresh browser bridge status"
          disabled={!connected || !!loading}
          aria-busy={loading === "refresh"}
          onClick={() => setRefreshKey((n) => n + 1)}
        >
          <Icon name="refresh" className={loading === "refresh" ? "action-spinning" : undefined} />
        </button>
      }
    >
      {(open) =>
        open && (
          <LazyOverlay
            loader={loadBrowserBridgePanel}
            properties={{ connected, refreshKey, onLoadingChange: setLoading }}
            loading={
              <div className="browser-bridge-body">
                <p className="browser-bridge-detail" role="status">
                  Checking browser bridge...
                </p>
              </div>
            }
            error={(retry) => (
              <div className="browser-bridge-body">
                <p className="browser-bridge-detail browser-bridge-tone-error" role="alert">
                  Could not load browser bridge status.
                </p>
                <div className="browser-bridge-actions">
                  <button type="button" className="btn-ghost" onClick={retry}>
                    Retry
                  </button>
                </div>
              </div>
            )}
          />
        )
      }
    </SidebarPopover>
  );
}
