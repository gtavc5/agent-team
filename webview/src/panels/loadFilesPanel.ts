import type { ComponentProps, ComponentType } from "react";
import type { FilesPanel } from "./FilesPanel";

export type FilesPanelProps = ComponentProps<typeof FilesPanel>;

export function loadFilesPanel(): Promise<{ default: ComponentType<FilesPanelProps> }> {
  return import("./FilesPanel").then((module) => ({ default: module.FilesPanel }));
}
