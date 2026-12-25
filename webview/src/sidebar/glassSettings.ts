import { readSetting, writeSetting } from "../workspace/viewSettings";

export const GLASS_STORAGE_KEY = "yaat-glass";
export const DEFAULT_GLASS_PERCENT = 78;
export const GLASS_REGIONS = ["sidebar", "chat", "panel"] as const;

export type GlassRegion = (typeof GLASS_REGIONS)[number];

export interface GlassSettings {
  sidebar: number;
  chat: number;
  panel: number;
}

export const DEFAULT_GLASS_SETTINGS: GlassSettings = {
  sidebar: DEFAULT_GLASS_PERCENT,
  chat: DEFAULT_GLASS_PERCENT,
  panel: DEFAULT_GLASS_PERCENT,
};

const LEGACY_PRESETS: Record<string, number> = {
  airy: 56,
  standard: 78,
  focused: 88,
};

const NUMERIC_STRING = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

export const GLASS_STYLE_PROPERTIES = [
  "--glass-opacity",
  "--glass-blur",
  ...GLASS_REGIONS.flatMap((region) => [
    `--glass-${region}-opacity`,
    `--glass-${region}-blur`,
    `--glass-${region}-saturation`,
  ]),
] as const;

export function clampGlassPercent(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_GLASS_PERCENT;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function percentOr(value: unknown, fallback: number): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? clampGlassPercent(value) : fallback;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return clampGlassPercent(parsed);
  }
  return fallback;
}

function uniform(percent: number): GlassSettings {
  const value = clampGlassPercent(percent);
  return { sidebar: value, chat: value, panel: value };
}

export function normalizeGlassSettings(
  settings: Partial<Record<keyof GlassSettings, unknown>>,
): GlassSettings {
  return {
    sidebar: percentOr(settings.sidebar, DEFAULT_GLASS_PERCENT),
    chat: percentOr(settings.chat, DEFAULT_GLASS_PERCENT),
    panel: percentOr(settings.panel, DEFAULT_GLASS_PERCENT),
  };
}

// Blur grows with translucency: 0px at 0%, 23px at the 78% default, 30px at 100%.
export function glassBlur(percent: number): number {
  const clamped = clampGlassPercent(percent);
  return clamped === 0 ? 0 : Math.round(clamped * 0.3);
}

export function parseGlassSettings(raw: string | null | undefined): GlassSettings {
  if (raw == null) return { ...DEFAULT_GLASS_SETTINGS };
  const trimmed = raw.trim();
  if (!trimmed) return { ...DEFAULT_GLASS_SETTINGS };

  const legacy = LEGACY_PRESETS[trimmed];
  if (legacy !== undefined) return uniform(legacy);

  if (NUMERIC_STRING.test(trimmed)) return uniform(Number(trimmed));

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ...DEFAULT_GLASS_SETTINGS };
  }
  if (typeof parsed === "number") {
    return Number.isFinite(parsed) ? uniform(parsed) : { ...DEFAULT_GLASS_SETTINGS };
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return normalizeGlassSettings(parsed);
  }
  return { ...DEFAULT_GLASS_SETTINGS };
}

export function serializeGlassSettings(settings: GlassSettings): string {
  return JSON.stringify(normalizeGlassSettings(settings));
}

export function readGlassSettings(): GlassSettings {
  return parseGlassSettings(readSetting(GLASS_STORAGE_KEY));
}

export function writeGlassSettings(settings: GlassSettings): void {
  writeSetting(GLASS_STORAGE_KEY, serializeGlassSettings(settings));
}

export function glassOverall(settings: GlassSettings): number {
  const { sidebar, chat, panel } = normalizeGlassSettings(settings);
  return Math.round((sidebar + chat + panel) / 3);
}

export function isUniformGlass(settings: GlassSettings): boolean {
  const { sidebar, chat, panel } = normalizeGlassSettings(settings);
  return sidebar === chat && chat === panel;
}

export function isDefaultGlass(settings: GlassSettings): boolean {
  const { sidebar, chat, panel } = normalizeGlassSettings(settings);
  return (
    sidebar === DEFAULT_GLASS_PERCENT &&
    chat === DEFAULT_GLASS_PERCENT &&
    panel === DEFAULT_GLASS_PERCENT
  );
}

export function glassStyleVariables(settings: GlassSettings): Record<string, string> {
  const normalized = normalizeGlassSettings(settings);
  const overall = glassOverall(normalized);
  const variables: Record<string, string> = {
    "--glass-opacity": `${overall}%`,
    "--glass-blur": `${glassBlur(overall)}px`,
  };
  for (const region of GLASS_REGIONS) {
    const percent = normalized[region];
    variables[`--glass-${region}-opacity`] = `${percent}%`;
    variables[`--glass-${region}-blur`] = `${glassBlur(percent)}px`;
    // Keep the region visually untouched when no blur remains instead of saturating the bare wallpaper.
    variables[`--glass-${region}-saturation`] =
      glassBlur(percent) === 0 ? "100%" : "var(--glass-saturation)";
  }
  return variables;
}
