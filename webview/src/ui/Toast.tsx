import type { ReactNode } from "react";
import { Icon } from "./Icon";
import { exitPopup } from "./useExitMotion";
import "./Toast.css";

export interface Notice {
  title: string;
  detail?: string;
  tone?: "info" | "success" | "warning" | "error";
}

export function Toast({
  title,
  detail,
  tone = "info",
  onDismiss,
  children,
  role = "status",
}: Notice & {
  onDismiss?: () => void;
  children?: ReactNode;
  role?: "status" | "alert" | "presentation";
}) {
  const icon = tone === "success" ? "check" : tone === "info" ? "info" : "alert";
  const text = (
    <>
      <span className="toast-symbol">
        <Icon name={icon} />
      </span>
      <span className="toast-copy">
        {detail ? (
          <>
            <strong>{title}</strong>
            <span>{detail}</span>
          </>
        ) : (
          title
        )}
      </span>
    </>
  );
  return (
    <div className={`toast toast-${tone}`} ref={exitPopup} role={role}>
      {onDismiss ? (
        <button type="button" className="toast-dismiss" title="Dismiss" onClick={onDismiss}>
          {text}
        </button>
      ) : (
        text
      )}
      {children}
    </div>
  );
}
