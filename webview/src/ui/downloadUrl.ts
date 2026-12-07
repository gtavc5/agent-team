function downloadName(basename: string, suggestedName?: string): string {
  if (!suggestedName) return basename;
  const extension = /\.[^.\/\\\s]+$/;
  const suffix = extension.exec(basename.replace(/^\.+/, ""))?.[0];
  return suffix && !extension.test(suggestedName.split(/[\\/]/).pop()?.replace(/^\.+/, "") || "")
    ? suggestedName + suffix
    : suggestedName;
}

export function imageDownloadLink(
  src: string,
  suggestedName?: string,
): { href: string; download: string; external: boolean } | null {
  if (/^data:image\//i.test(src) || /^blob:/i.test(src)) {
    const subtype = /^data:image\/([a-z0-9-]+)/i.exec(src)?.[1];
    return {
      href: src,
      download: downloadName(subtype ? `image.${subtype}` : "image", suggestedName),
      external: false,
    };
  }
  if (!src || src.includes("\\")) return null;
  if (!/^(?:https?:\/\/|\/|(?:\.\/)?(?:uploads\/|api\/file\/raw(?:[?#]|$)))/i.test(src))
    return null;
  const route = src.split(/[?#]/, 1)[0];
  let url: URL;
  try {
    url = new URL(src, document.baseURI);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  const external = url.origin !== location.origin;
  const mount = new URL(".", document.baseURI).pathname;
  const path = url.pathname.startsWith(mount)
    ? url.pathname.slice(mount.length)
    : url.pathname.slice(1);
  const upload = /^uploads\/[^/]+$/.test(path);
  const raw = path === "api/file/raw";
  if (!external && !upload && !raw) return null;
  let basename = url.pathname.split("/").pop() || "image";
  try {
    basename = decodeURIComponent(basename);
  } catch {
    // Keep the URL spelling for malformed filename escapes.
  }
  if (raw && !external) basename = url.searchParams.get("path")?.split(/[\\/]/).pop() || basename;
  const existingName = !external && upload && url.searchParams.get("name");
  const download = existingName || downloadName(basename, suggestedName);
  if (external) return { href: src, download, external };
  url.searchParams.set("download", "1");
  if (upload && suggestedName && !existingName) url.searchParams.set("name", download);
  return { href: route + url.search + url.hash, download, external };
}
