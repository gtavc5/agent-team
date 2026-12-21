import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SegmentedControl } from "../ui/SegmentedControl";
import {
  voiceVendors,
  voiceVendor,
  selectVoiceVendor,
  readVoiceKey,
  saveVoiceKey,
  type VoiceVendor,
} from "../ui/voice";
import { SidebarPopover } from "./SidebarPopover";
import "./VoiceSettings.css";

function VoiceControls() {
  const [vendor, setVendor] = useState<VoiceVendor>("deepseek");
  const [status, setStatus] = useState("Checking server key…");
  const [storageError, setStorageError] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    try {
      setVendor(voiceVendor());
    } catch {
      setStorageError(true);
    }
  }, []);

  useLayoutEffect(() => {
    // Assign the property only. React's value/defaultValue can put a key in serialized HTML.
    try {
      input.current!.value = readVoiceKey(vendor);
    } catch {
      input.current!.value = "";
      setStorageError(true);
    }
  }, [vendor]);

  useEffect(() => {
    if (vendor !== "deepseek") return;
    const controller = new AbortController();
    setStatus("Checking server key…");
    void (async () => {
      try {
        const res = await fetch("api/voice/status", {
          signal: controller.signal,
          cache: "no-store",
        });
        const body: unknown = res.ok ? await res.json() : null;
        if (controller.signal.aborted) return;
        if (
          !body ||
          typeof body !== "object" ||
          !("deepseekReady" in body) ||
          typeof body.deepseekReady !== "boolean"
        )
          throw new Error();
        setStatus(body.deepseekReady ? "Server key ready" : "DeepSeek key missing on server");
      } catch {
        if (!controller.signal.aborted) setStatus("Server key status unavailable");
      }
    })();
    return () => controller.abort();
  }, [vendor]);

  const local = vendor !== "deepseek";
  return (
    <div className="voice-controls">
      <SegmentedControl
        label="Voice provider"
        options={voiceVendors}
        value={vendor}
        onChange={(choice) => {
          try {
            selectVoiceVendor(choice);
            setVendor(choice);
            setStorageError(false);
          } catch {
            setStorageError(true);
          }
        }}
      />
      <div className="voice-key" inert={!local}>
        <div>
          <input
            ref={input}
            type="password"
            autoComplete="off"
            aria-label="API key"
            placeholder="API key"
            disabled={!local}
            onChange={(event) => {
              if (!local) return;
              try {
                saveVoiceKey(vendor, event.currentTarget.value);
                setStorageError(false);
              } catch {
                setStorageError(true);
              }
            }}
          />
        </div>
      </div>
      <p role="status">
        {storageError
          ? "Could not access browser storage."
          : local
            ? "Key saved only in this browser"
            : status}
      </p>
    </div>
  );
}

export function VoiceSettings({ sidebarOpen }: { sidebarOpen: boolean }) {
  return (
    <SidebarPopover
      label="Voice"
      icon="mic"
      sidebarOpen={sidebarOpen}
      triggerClass="sidebar-debug-action"
      className="voice-settings"
    >
      {(open) => open && <VoiceControls />}
    </SidebarPopover>
  );
}
