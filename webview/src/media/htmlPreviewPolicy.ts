export type HtmlViewportPreset = "responsive" | "mobile" | "tablet" | "desktop";

export type HtmlPreviewMode = "static" | "interactive";

export function detectHtmlFeatures(source: string): {
  hasScripts: boolean;
  hasExternalRefs: boolean;
} {
  return {
    hasScripts: /<script\b|\bon[a-z]{2,20}\s*=|javascript:/i.test(source),
    hasExternalRefs:
      /(?:src(?:set)?|href|poster|action)\s*=\s*["']?\s*(?:https?:|\/\/)|(?:url\(|@import)\s*["']?\s*(?:https?:|\/\/)/i.test(
        source,
      ),
  };
}

export function snippetCsp(mode: HtmlPreviewMode): string {
  const scriptSrc = mode === "interactive" ? "'unsafe-inline'" : "'none'";
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
  ].join("; ");
}

// The CSP must precede every byte of the snippet, including bogus head tags in comments.
export function buildSnippetSrcdoc(source: string, mode: HtmlPreviewMode): string {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${snippetCsp(mode)}"><meta name="referrer" content="no-referrer">${source}`;
}

export function sandboxAttrFor(mode: HtmlPreviewMode): string {
  return mode === "interactive" ? "allow-scripts" : "";
}
