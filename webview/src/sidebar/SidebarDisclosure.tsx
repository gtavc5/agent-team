import type { ComponentPropsWithRef } from "react";

export function SidebarDisclosure({
  open,
  className,
  children,
  ...props
}: ComponentPropsWithRef<"div"> & { open: boolean }) {
  return (
    <div
      {...props}
      className={`sidebar-disclosure${open ? " open" : ""}${className ? ` ${className}` : ""}`}
      aria-hidden={!open}
      inert={!open}
    >
      <div className="sidebar-disclosure-body">
        <div className="sidebar-disclosure-content">{children}</div>
      </div>
    </div>
  );
}
