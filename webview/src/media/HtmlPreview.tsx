import { useEffect, useRef, useState } from "react";
import type { ReaderContext } from "../domain/documentTypes";
import { HtmlStage } from "./HtmlStage";
import {
  createHtmlPreview,
  revokeHtmlPreview,
  type HtmlPreviewGrantResponse,
} from "./htmlPreviewClient";
import type { HtmlPreviewMode, HtmlViewportPreset } from "./htmlPreviewPolicy";

export function HtmlPreview({
  context,
  path,
  viewport,
  onViewport,
}: {
  context: ReaderContext;
  path: string;
  viewport: HtmlViewportPreset;
  onViewport: (preset: HtmlViewportPreset) => void;
}) {
  const [request, setRequest] = useState<{ mode: HtmlPreviewMode; snapshotId?: string }>({
    mode: "static",
  });
  const [grant, setGrant] = useState<HtmlPreviewGrantResponse>();
  const [error, setError] = useState<string>();
  const active = useRef<string | undefined>(undefined);
  useEffect(
    () => () => {
      if (active.current) revokeHtmlPreview(active.current);
    },
    [],
  );
  const kind = context.kind;
  const id = context.kind === "workspace" ? context.wsId : context.projectId;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scope: ReaderContext =
      kind === "workspace" ? { kind, wsId: id } : { kind, projectId: id };
    void createHtmlPreview(scope, path, request.mode, controller.signal, request.snapshotId)
      .then((created) => {
        if (controller.signal.aborted) {
          revokeHtmlPreview(created.id);
          return;
        }
        active.current = created.id;
        setGrant(created);
        timer = setTimeout(
          () => {
            setGrant(undefined);
            setError("Preview expired.");
          },
          Math.max(0, created.expiresAt - Date.now()),
        );
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [kind, id, path, request]);
  const placeholder = error ? (
    <div className="file-note file-error">
      {error}{" "}
      <button
        type="button"
        className="fp-btn"
        onClick={() => {
          setError(undefined);
          if (active.current) revokeHtmlPreview(active.current);
          setRequest({ mode: "static" });
        }}
      >
        Reload
      </button>
    </div>
  ) : (
    <div className="file-note">Loading preview…</div>
  );
  return (
    <HtmlStage
      viewport={viewport}
      onViewport={onViewport}
      placeholder={placeholder}
      frame={
        grant && {
          kind: "url",
          ...grant,
          title: path.split(/[\\/]/).pop() || path,
          openInNewTabUrl: grant.url,
          onToggleMode: () => {
            setGrant(undefined);
            setRequest({
              mode: grant.mode === "interactive" ? "static" : "interactive",
              snapshotId: grant.id,
            });
          },
        }
      }
    />
  );
}
