import { useEffect, useState } from "react";
import { usePreviewSource } from "../media/usePreviewSource";
import { CopyButton } from "../ui/CopyButton";

export function useImagePreview(raw: string | undefined) {
  const { imageProps, failed } = usePreviewSource(raw, "inline");
  const [loaded, setLoaded] = useState<string>();
  if (loaded && loaded !== imageProps.src) setLoaded(undefined);
  return {
    imageProps: { ...imageProps, onLoad: () => setLoaded(imageProps.src) },
    ready: !failed && !!raw && loaded === imageProps.src,
    failed,
  };
}

// Image errors carry no HTTP status. Diagnose only a failed original, without fetching its body.
function ImageError({ raw }: { raw: string }) {
  const [detail, setDetail] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetch(raw, { method: "HEAD", signal })
      .then((response) => {
        if (!response.ok) return `HTTP ${response.status}`;
        if (!response.headers.get("content-type")?.startsWith("image/"))
          return "The response is not an image.";
        return "Invalid image data.";
      })
      .catch(String)
      .then((message) => {
        if (!signal.aborted) setDetail(message);
      });
    return () => controller.abort();
  }, [raw]);
  return <div className="file-note file-error">Could not load image{detail && `: ${detail}`}</div>;
}

export function ImagePreview({
  preview,
  alt,
}: {
  preview: ReturnType<typeof useImagePreview>;
  alt: string;
}) {
  if (preview.failed && preview.imageProps.src)
    return <ImageError key={preview.imageProps.src} raw={preview.imageProps.src} />;
  return (
    <div className="file-image">
      <img {...preview.imageProps} alt={alt} />
    </div>
  );
}

async function toPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  const url = URL.createObjectURL(blob);
  try {
    // Use the browser's image decoder, including SVG and ICO support.
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas unavailable");
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (png) => (png ? resolve(png) : reject(new Error("PNG encoding failed"))),
        "image/png",
      );
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function CopyImageButton({
  raw,
  preview,
}: {
  raw: string;
  preview: ReturnType<typeof useImagePreview>;
}) {
  if (typeof ClipboardItem !== "function" || typeof navigator.clipboard?.write !== "function")
    return null;

  async function copy(signal: AbortSignal) {
    const png = (async () => {
      const response = await fetch(raw, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (!blob.type.startsWith("image/")) throw new Error("The response is not an image.");
      signal.throwIfAborted();
      const result = await toPng(blob);
      signal.throwIfAborted();
      return result;
    })();
    // Start write during the click, even if PNG conversion is asynchronous.
    await Promise.all([
      png,
      (async () => navigator.clipboard.write([new ClipboardItem({ "image/png": png })]))(),
    ]);
  }

  return (
    <CopyButton
      className="fp-btn icon-btn"
      label="Copy image"
      icon="copyImage"
      disabled={!preview.ready}
      copy={copy}
    />
  );
}
