import { useCallback, useEffect, useRef, useState } from "react";
import type { Workspace } from "../domain/client";
import { productionRoot } from "../ui/builds";
import { Icon } from "../ui/Icon";
import { readSetting, writeSetting } from "../workspace/viewSettings";
import { SidePanel } from "./SidePanel";
import type { useWorkspacePanels } from "./useWorkspacePanels";
import { WebShell } from "./WebShell";
import "./verification.css";

// Only the origin is shared. Keep paths, queries and bootstrap capabilities out
// of persisted settings; the routing cookie belongs to the preview listener.
const LEASE = "verification.origin";

type Request = { url: string; tab: boolean };

export function VerificationPanel({
  workspace,
  chrome,
  previewLink,
}: {
  workspace: Workspace;
  chrome: ReturnType<typeof useWorkspacePanels>["filesChrome"];
  previewLink?: { url: string };
}) {
  const [shell, setShell] = useState(false);
  useEffect(() => {
    if (previewLink) setShell(false);
  }, [previewLink]);
  return (
    <SidePanel title="Verify" subtitle={workspace.name} {...chrome}>
      <div className="verification-tabs">
        <button className="btn-inline" aria-pressed={!shell} onClick={() => setShell(false)}>
          <Icon name="globe" />
          Preview
        </button>
        <button className="btn-inline" aria-pressed={shell} onClick={() => setShell(true)}>
          <Icon name="input" />
          WebShell
        </button>
      </div>
      {shell ? (
        workspace.archivedAt ? (
          <p className="verification-hint">Restore this workspace to open a shell.</p>
        ) : (
          <WebShell wsId={workspace.id} />
        )
      ) : (
        <Preview key={workspace.id} link={previewLink} />
      )}
    </SidePanel>
  );
}

function Preview({ link }: { link?: { url: string } }) {
  const [address, setAddress] = useState(() => link?.url ?? readSetting(LEASE) ?? "");
  const [frame, setFrame] = useState<string>();
  const [notice, setNotice] = useState("");
  const [replace, setReplace] = useState<{ from: string; request: Request }>();
  const current = useRef<AbortController | null>(null);

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== LEASE) return;
      current.current?.abort();
      setReplace(undefined);
      setFrame(undefined);
      setNotice(
        event.newValue
          ? `Preview switched to ${event.newValue} in another tab.`
          : "Preview cleared in another tab.",
      );
    };
    window.addEventListener("storage", changed);
    return () => {
      current.current?.abort();
      window.removeEventListener("storage", changed);
    };
  }, []);

  const open = useCallback(async (request: Request, confirmed?: string) => {
    current.current?.abort();
    setReplace(undefined);
    setNotice("");
    const raw = request.url.trim();
    const target = URL.parse(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (!target || target.username || target.password)
      return setNotice("Enter a local HTTP or HTTPS address without credentials.");
    const from = readSetting(LEASE);
    if (from && from !== target.origin && confirmed !== from) return setReplace({ from, request });
    // Reserve the tab during the user's gesture, not after the network round trip.
    const tab = request.tab ? window.open("about:blank", "_blank") : null;
    if (request.tab && !tab) return setNotice("Allow pop-ups to open a new tab.");
    if (tab) tab.opener = null;
    const controller = new AbortController();
    current.current = controller;
    controller.signal.addEventListener("abort", () => tab?.close(), { once: true });
    try {
      const response = await fetch(new URL("api/preview", productionRoot(location.href)), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: target.href }),
        signal: controller.signal,
      });
      const body = (await response.json()) as { url?: string; error?: string };
      if (controller.signal.aborted) return;
      if (!response.ok || !body.url) throw new Error(body.error ?? "Preview unavailable");
      const preview = new URL(body.url);
      if (preview.origin === location.origin || !/^https?:$/.test(preview.protocol))
        throw new Error("A separate preview origin is required.");
      if (
        !tab &&
        ((location.protocol === "https:" && preview.protocol === "http:") ||
          preview.hostname !== location.hostname)
      ) {
        setNotice("Open in a new tab, or configure an HTTPS preview origin on this host.");
        return;
      }
      writeSetting(LEASE, target.origin);
      if (tab) {
        if (from !== target.origin) setFrame(undefined);
        tab.location.replace(preview.href);
      } else setFrame(preview.href);
    } catch (error) {
      tab?.close();
      if (!controller.signal.aborted)
        setNotice(error instanceof Error ? error.message : "Preview unavailable");
    } finally {
      if (current.current === controller) current.current = null;
    }
  }, []);
  useEffect(() => {
    if (!link) return;
    setAddress(link.url);
    void open({ url: link.url, tab: false });
  }, [link, open]);

  return (
    <>
      <form
        className="verification-address"
        onSubmit={(event) => {
          event.preventDefault();
          void open({ url: address, tab: false });
        }}
      >
        <input
          aria-label="Preview address"
          placeholder="localhost:5173"
          autoComplete="off"
          spellCheck={false}
          value={address}
          onChange={(event) => {
            setAddress(event.target.value);
            setReplace(undefined);
          }}
        />
        <button
          type="submit"
          className="side-panel-btn"
          title="Load preview"
          aria-label="Load preview"
          disabled={!address.trim()}
        >
          <Icon name="play" />
        </button>
        <button
          type="button"
          className="side-panel-btn"
          title="Open in new tab"
          aria-label="Open in new tab"
          disabled={!address.trim()}
          onClick={() => void open({ url: address, tab: true })}
        >
          <Icon name="external" />
        </button>
      </form>
      {replace ? (
        <div className="verification-hint" role="status">
          Replace {replace.from} across this browser? Only one service can be previewed at a time.{" "}
          <button className="btn-inline" onClick={() => void open(replace.request, replace.from)}>
            Replace
          </button>
          <button className="btn-inline" onClick={() => setReplace(undefined)}>
            Cancel
          </button>
        </div>
      ) : notice ? (
        <div className="verification-hint" role="status">
          {notice}
        </div>
      ) : (
        !frame && (
          <p className="verification-hint">
            Enter a local, LAN or Tailscale address reachable from the YAAT host.
          </p>
        )
      )}
      {frame && (
        <iframe
          title="Live preview"
          className="verification-frame"
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-downloads"
          referrerPolicy="no-referrer"
          src={frame}
        />
      )}
    </>
  );
}
