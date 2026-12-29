import { previewBridge } from "../../../shared/html-preview-bridge";
import program from "./previewRuntime.ts?program";

export function previewToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

export type HtmlViewportPreset = "responsive" | "mobile" | "tablet" | "desktop";

export type HtmlPreviewMode = "static" | "interactive";

function snippetCsp(mode: HtmlPreviewMode, nonce: string): string {
  const scriptSrc = mode === "interactive" ? "'unsafe-inline'" : `'nonce-${nonce}'`;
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
export function buildSnippetSrcdoc(source: string, mode: HtmlPreviewMode, token: string): string {
  const nonce = previewToken();
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${snippetCsp(mode, nonce)}"><meta name="referrer" content="no-referrer">${previewBridge(nonce, token, program)}${source}`;
}
