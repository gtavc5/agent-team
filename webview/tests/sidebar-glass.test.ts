import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_GLASS_SETTINGS,
  GLASS_PRESETS,
  GLASS_STORAGE_KEY,
  GLASS_STYLE_PROPERTIES,
  glassBlur,
  glassOverall,
  glassPresetSettings,
  glassStyleVariables,
  isDefaultGlass,
  isUniformGlass,
  matchingGlassPreset,
  parseGlassSettings,
  readGlassSettings,
  serializeGlassSettings,
  writeGlassSettings,
} from "../src/sidebar/glassSettings";

afterEach(() => {
  localStorage.clear();
});

describe("glassSettings parsing and migration", () => {
  it("defaults to 78% for all regions when nothing is stored", () => {
    expect(parseGlassSettings(null)).toEqual(DEFAULT_GLASS_SETTINGS);
    expect(parseGlassSettings(undefined)).toEqual(DEFAULT_GLASS_SETTINGS);
    expect(parseGlassSettings("")).toEqual(DEFAULT_GLASS_SETTINGS);
    expect(parseGlassSettings("   ")).toEqual(DEFAULT_GLASS_SETTINGS);
  });

  it("migrates legacy airy/standard/focused presets to uniform percentages", () => {
    expect(parseGlassSettings("airy")).toEqual({ sidebar: 56, chat: 56, panel: 56 });
    expect(parseGlassSettings("standard")).toEqual({ sidebar: 78, chat: 78, panel: 78 });
    expect(parseGlassSettings("focused")).toEqual({ sidebar: 88, chat: 88, panel: 88 });
  });

  it("accepts JSON objects and clamps or fills every region", () => {
    expect(parseGlassSettings('{"sidebar":42,"chat":65,"panel":90}')).toEqual({
      sidebar: 42,
      chat: 65,
      panel: 90,
    });
    expect(parseGlassSettings('{"sidebar":-12.4,"chat":150,"panel":78.6}')).toEqual({
      sidebar: 0,
      chat: 100,
      panel: 79,
    });
    expect(parseGlassSettings('{"sidebar":50}')).toEqual({
      sidebar: 50,
      chat: 78,
      panel: 78,
    });
    expect(parseGlassSettings('{"sidebar":"oops","chat":null,"panel":33}')).toEqual({
      sidebar: 78,
      chat: 78,
      panel: 33,
    });
  });

  it("accepts single numeric strings and JSON numbers, clamping out-of-range values", () => {
    expect(parseGlassSettings("0")).toEqual({ sidebar: 0, chat: 0, panel: 0 });
    expect(parseGlassSettings("42")).toEqual({ sidebar: 42, chat: 42, panel: 42 });
    expect(parseGlassSettings("-5")).toEqual({ sidebar: 0, chat: 0, panel: 0 });
    expect(parseGlassSettings("120")).toEqual({ sidebar: 100, chat: 100, panel: 100 });
    expect(parseGlassSettings("37.6")).toEqual({ sidebar: 38, chat: 38, panel: 38 });
  });

  it("falls back without throwing on corrupt or unrecognized values", () => {
    for (const raw of [
      "glass",
      "{broken",
      "[]",
      "null",
      "true",
      '"custom"',
      '{"sidebar":',
      "NaN",
      "Infinity",
    ]) {
      expect(parseGlassSettings(raw), raw).toEqual(DEFAULT_GLASS_SETTINGS);
    }
  });

  it("round-trips through serialization with normalized values", () => {
    const stored = serializeGlassSettings({ sidebar: 12.4, chat: 120, panel: -3 });
    expect(stored).toBe('{"sidebar":12,"chat":100,"panel":0}');
    expect(parseGlassSettings(stored)).toEqual({ sidebar: 12, chat: 100, panel: 0 });
  });
});

describe("glassSettings storage and derivation", () => {
  it("reads and writes the yaat-glass localStorage key", () => {
    localStorage.setItem(GLASS_STORAGE_KEY, "focused");
    expect(readGlassSettings()).toEqual({ sidebar: 88, chat: 88, panel: 88 });

    writeGlassSettings({ sidebar: 10, chat: 20, panel: 30 });
    expect(localStorage.getItem(GLASS_STORAGE_KEY)).toBe('{"sidebar":10,"chat":20,"panel":30}');
    expect(readGlassSettings()).toEqual({ sidebar: 10, chat: 20, panel: 30 });
  });

  it("derives smooth blur from percentage", () => {
    expect(glassBlur(0)).toBe(0);
    expect(glassBlur(1)).toBe(0);
    expect(glassBlur(56)).toBe(17);
    expect(glassBlur(78)).toBe(23);
    expect(glassBlur(88)).toBe(26);
    expect(glassBlur(100)).toBe(30);
    expect(glassBlur(-10)).toBe(0);
    expect(glassBlur(200)).toBe(30);
  });

  it("maps each preset to uniform settings and matches only exact preset values", () => {
    expect(GLASS_PRESETS).toEqual({ airy: 56, standard: 78, focused: 88 });
    expect(glassPresetSettings("airy")).toEqual({ sidebar: 56, chat: 56, panel: 56 });
    expect(glassPresetSettings("standard")).toEqual({ sidebar: 78, chat: 78, panel: 78 });
    expect(glassPresetSettings("focused")).toEqual({ sidebar: 88, chat: 88, panel: 88 });

    expect(matchingGlassPreset(glassPresetSettings("airy"))).toBe("airy");
    expect(matchingGlassPreset(glassPresetSettings("standard"))).toBe("standard");
    expect(matchingGlassPreset(glassPresetSettings("focused"))).toBe("focused");
    expect(matchingGlassPreset({ sidebar: 56, chat: 56, panel: 78 })).toBeNull();
    expect(matchingGlassPreset({ sidebar: 40, chat: 40, panel: 40 })).toBeNull();
    expect(matchingGlassPreset({ sidebar: 100, chat: 100, panel: 100 })).toBeNull();
  });

  it("derives overall, uniform, default and CSS variable state", () => {
    const mixed = { sidebar: 20, chat: 70, panel: 90 };
    expect(glassOverall(mixed)).toBe(60);
    expect(isUniformGlass(mixed)).toBe(false);
    expect(isDefaultGlass(mixed)).toBe(false);
    expect(isUniformGlass(DEFAULT_GLASS_SETTINGS)).toBe(true);
    expect(isDefaultGlass(DEFAULT_GLASS_SETTINGS)).toBe(true);

    const variables = glassStyleVariables({ sidebar: 0, chat: 56, panel: 100 });
    expect(Object.keys(variables).sort()).toEqual([...GLASS_STYLE_PROPERTIES].sort());
    expect(variables).toMatchObject({
      "--glass-opacity": "52%",
      "--glass-blur": "16px",
      "--glass-sidebar-opacity": "0%",
      "--glass-sidebar-blur": "0px",
      "--glass-sidebar-saturation": "100%",
      "--glass-chat-opacity": "56%",
      "--glass-chat-blur": "17px",
      "--glass-chat-saturation": "var(--glass-saturation)",
      "--glass-panel-opacity": "100%",
      "--glass-panel-blur": "30px",
      "--glass-panel-saturation": "var(--glass-saturation)",
    });
    expect(glassStyleVariables({ sidebar: 1, chat: 3, panel: 0 })).toMatchObject({
      "--glass-sidebar-saturation": "100%",
      "--glass-chat-saturation": "var(--glass-saturation)",
      "--glass-panel-saturation": "100%",
    });
  });
});
