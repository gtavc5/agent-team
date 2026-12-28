export interface PreviewRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type PreviewIntent = "ask" | "adopt" | "fix";
export interface PreviewInk {
  active: boolean;
  picking: boolean;
  intent: PreviewIntent;
  editingKey: string | null;
  adjustEdge: "start" | "end" | null;
  picks: { key: string; start: number; end: number; intent: PreviewIntent }[];
}
export type PreviewCommand =
  | { type: "ink"; state: PreviewInk }
  | { type: "box"; id: number; box: PreviewRect }
  | { type: "yaat-pick-jump"; key: string };
export type PreviewAction =
  | { type: "live"; excerpt: string }
  | { type: "shortcut"; key: "Escape" | "1" | "2" | "3" | "b" | "undo" }
  | { type: "edit"; key: string | null }
  | { type: "stroke"; start: number; end: number; exact: string; heading: string };
export interface PreviewCapture {
  text: string;
  heading: string;
  scrollX: number;
  scrollY: number;
  elements: {
    selector: string;
    tag: string;
    id: string;
    classes: string[];
    text: string;
    rect: PreviewRect;
    styles: Record<string, string>;
  }[];
  html: string;
  svg: string;
}

// No untrusted bytes precede this parser-blocking script, including on malformed pages.
export function previewBridge(nonce: string, token: string, program: string): string {
  if (!/^[a-f0-9]{32}$/.test(token) || !/^[a-f0-9]{32}$/.test(nonce))
    throw Error("Invalid preview binding");
  return `<script nonce="${nonce}" data-token="${token}">${program}</script>`;
}
