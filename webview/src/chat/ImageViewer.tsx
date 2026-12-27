import { useLayoutEffect, useRef, useState } from "react";
import type { imageDownloadLink } from "../ui/downloadUrl";
import { usePreviewSource } from "../media/usePreviewSource";
import { Icon } from "../ui/Icon";
import { attachGestures } from "./imageGestures";

export default function ImageViewer({
  src,
  caption,
  diagramWidth,
  link,
  onClose,
}: {
  src: string;
  caption: string;
  diagramWidth?: string;
  link: ReturnType<typeof imageDownloadLink>;
  onClose: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const controls = useRef<ReturnType<typeof attachGestures> | null>(null);
  const [percent, setPercent] = useState(100);
  const { failed, imageProps, loadOriginal } = usePreviewSource(src, "viewer");
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    if (!image.current) return;
    const viewer = attachGestures(stage.current!, image.current, setPercent, () => close.current());
    controls.current = viewer;
    return () => {
      controls.current = null;
      viewer.dispose();
    };
  }, [failed]);

  return (
    <>
      <div ref={stage} className="lightbox-stage" onClick={failed ? onClose : undefined}>
        {failed ? (
          <span role="status">Preview unavailable</span>
        ) : (
          <img
            ref={image}
            style={{ width: diagramWidth }}
            {...imageProps}
            alt={caption}
            draggable={false}
          />
        )}
      </div>
      {loadOriginal && (
        <button type="button" className="btn-inline lightbox-original" onClick={loadOriginal}>
          Load original
        </button>
      )}
      <div className="lightbox-dock" role="group" aria-label="Image controls">
        <button
          type="button"
          className="lightbox-btn"
          disabled={failed || percent <= 50}
          aria-label="Zoom out"
          title="Zoom out"
          onClick={() => controls.current?.zoom(0.8)}
        >
          <Icon name="minus" />
        </button>
        <button
          type="button"
          className="lightbox-btn lightbox-reset"
          disabled={failed}
          aria-label="Reset zoom"
          title="Reset zoom"
          onClick={() => controls.current?.reset()}
        >
          {percent}%
        </button>
        <button
          type="button"
          className="lightbox-btn"
          disabled={failed || percent >= 600}
          aria-label="Zoom in"
          title="Zoom in"
          onClick={() => controls.current?.zoom(1.25)}
        >
          <Icon name="plus" />
        </button>
        {link && (
          <>
            <a
              className="lightbox-btn"
              aria-label="Download"
              title="Download"
              href={link.href}
              download={link.download}
              {...(link.external && { target: "_blank", rel: "noopener noreferrer" })}
            >
              <Icon name="download" />
            </a>
            <a
              className="lightbox-btn"
              aria-label="Open raw"
              title="Open raw"
              href={src}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Icon name="external" />
            </a>
          </>
        )}
      </div>
    </>
  );
}
