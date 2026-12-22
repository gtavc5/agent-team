import { LazyOverlay } from "../workspace/LazyOverlay";
import { SidebarPopover } from "./SidebarPopover";
import "./VoiceSettings.css";

const loadVoiceControls = () =>
  import("./VoiceControls").then((module) => ({ default: module.VoiceControls }));

export function VoiceSettings({ sidebarOpen }: { sidebarOpen: boolean }) {
  return (
    <SidebarPopover
      label="Voice"
      icon="mic"
      sidebarOpen={sidebarOpen}
      triggerClass="sidebar-debug-action"
      className="voice-settings"
    >
      {(open) =>
        open && (
          <LazyOverlay
            loader={loadVoiceControls}
            properties={{}}
            loading={
              <div className="voice-controls">
                <p role="status">Loading voice settings…</p>
              </div>
            }
            error={(retry) => (
              <div className="voice-controls">
                <p role="alert">Could not load voice settings.</p>
                <button type="button" className="btn-ghost" onClick={retry}>
                  Retry
                </button>
              </div>
            )}
          />
        )
      }
    </SidebarPopover>
  );
}
