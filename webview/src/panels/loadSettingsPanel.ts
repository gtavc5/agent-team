import type { ComponentProps, ComponentType } from "react";
import type { SettingsPanel } from "./SettingsPanel";

export type SettingsPanelProps = ComponentProps<typeof SettingsPanel>;

export function loadSettingsPanel(): Promise<{ default: ComponentType<SettingsPanelProps> }> {
  return import("./SettingsPanel").then((module) => ({ default: module.SettingsPanel }));
}
