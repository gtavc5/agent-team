import { useState } from "react";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";
import { localMediaPath } from "./localMedia";

export function usePreviewSource(src: string | undefined, surface: "chip" | "inline" | "viewer") {
  const mobile = useMedia(PHONE);
  const [fallback, setFallback] = useState<{ src: string | undefined; failed: boolean }>();
  if (fallback && fallback.src !== src) setFallback(undefined);
  const path = mobile && src && !fallback && localMediaPath(src);
  let preview: string | undefined;
  if (src && path && /\.(png|jpe?g|webp|gif|bmp)$/i.test(path)) {
    const width =
      surface === "chip"
        ? 480
        : surface === "inline"
          ? 960
          : window.innerWidth * window.devicePixelRatio > 1200
            ? 1600
            : 1200;
    const url = new URL(src, document.baseURI);
    url.searchParams.set("preview", String(width));
    preview = src.split(/[?#]/, 1)[0] + url.search + url.hash;
  }
  const loadOriginal = () => setFallback({ src, failed: false });
  return {
    failed: !!fallback?.failed,
    loadOriginal: preview ? loadOriginal : undefined,
    imageProps: {
      src: preview ?? src,
      "data-original-src": preview ? src : undefined,
      onError: preview ? loadOriginal : () => setFallback({ src, failed: true }),
    },
  };
}
