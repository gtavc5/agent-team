import type { ReactNode } from "react";
import type { Workspace } from "../domain/client";
import "./SessionSummary.css";

export function SessionSummary({ ws, children }: { ws: Workspace; children?: ReactNode }) {
  const text = ws.lastPreview;
  return text && text !== ws.name ? <span className="session-summary clip">{text}</span> : children;
}
