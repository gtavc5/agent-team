import type { ReactNode } from "react";
import { ActionMenu } from "../ui/ActionMenu";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";

export function FileActions({ children }: { children: ReactNode }) {
  const phone = useMedia(PHONE);
  return phone ? (
    <ActionMenu label="File actions" triggerClass="fp-btn icon-btn" listClass="fp-action-list">
      {children}
    </ActionMenu>
  ) : (
    children
  );
}
