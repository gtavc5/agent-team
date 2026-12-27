import { imageDownloadLink } from "../ui/downloadUrl";

// Share the download allowlist, including deployments under a URL prefix.
export function localMediaPath(src: string) {
  if (!src || /^(?:data|blob):/i.test(src) || imageDownloadLink(src)?.external !== false) return;
  const url = new URL(src, document.baseURI);
  if (url.searchParams.get("download") === "1") return;
  return url.pathname.endsWith("/api/file/raw") ? url.searchParams.get("path") : url.pathname;
}

export function playbackKind(src: string) {
  const path = localMediaPath(src)?.trimEnd();
  if (path && /\.(mp4|m4v|mov|webm|ogv|mkv)$/i.test(path)) return "video";
  if (path && /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i.test(path)) return "audio";
}
