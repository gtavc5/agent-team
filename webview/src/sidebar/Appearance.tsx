import { WallpaperPeek } from "./WallpaperPeek";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { SidebarPopover } from "./SidebarPopover";
import { formatSize } from "../ui/format";
import { Icon } from "../ui/Icon";
import { useWorkspaceT } from "../ui/i18n/workspace";
import { SegmentedControl } from "../ui/SegmentedControl";
import {
  DEFAULT_GLASS_SETTINGS,
  GLASS_REGIONS,
  GLASS_STYLE_PROPERTIES,
  glassOverall,
  glassPresetSettings,
  glassStyleVariables,
  isDefaultGlass,
  isUniformGlass,
  matchingGlassPreset,
  readGlassSettings,
  writeGlassSettings,
  type GlassSettings,
} from "./glassSettings";
import { storedWallpaper, transcode, type Wallpaper } from "./wallpaper";
import "./Appearance.css";

interface ThemeController {
  get: () => "light" | "dark";
  subscribe: (listener: () => void) => () => void;
  toggle: () => void;
}

declare global {
  interface Window {
    // Installed synchronously by index.html, not by isolated component mounts.
    yaatTheme?: ThemeController;
  }
}

function LocalWallpaper() {
  const tr = useWorkspaceT();
  const idPrefix = useId();
  const [glass, setGlass] = useState<GlassSettings>(readGlassSettings);
  // An unreadable record may still need to be cleared. Only null means empty.
  const [wallpaper, setWallpaper] = useState<Wallpaper | null>();
  const hasWallpaper = wallpaper != null;
  useEffect(() => {
    if (!hasWallpaper) return;
    const style = document.body.style;
    for (const [property, value] of Object.entries(glassStyleVariables(glass))) {
      style.setProperty(property, value);
    }
    return () => {
      for (const property of GLASS_STYLE_PROPERTIES) style.removeProperty(property);
    };
  }, [glass, hasWallpaper]);

  const updateGlass = (next: GlassSettings) => {
    setGlass(next);
    writeGlassSettings(next);
  };
  const overall = glassOverall(glass);
  const uniform = isUniformGlass(glass);
  const changed = !isDefaultGlass(glass);
  const activePreset = matchingGlassPreset(glass);
  const presetOptions = useMemo(
    () =>
      [
        { value: "airy", label: tr("glassAiry") },
        { value: "standard", label: tr("glassStandard") },
        { value: "focused", label: tr("glassFocused") },
      ] as const,
    [tr],
  );
  const presetValues = useMemo(() => (activePreset ? [activePreset] : []), [activePreset]);
  const regionLabels = {
    sidebar: { label: tr("glassSidebar"), ariaLabel: tr("glassSidebarSlider") },
    chat: { label: tr("glassChat"), ariaLabel: tr("glassChatSlider") },
    panel: { label: tr("glassPanel"), ariaLabel: tr("glassPanelSlider") },
  } as const;

  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [pending, setPending] = useState<"read" | "choose" | "clear" | null>("read");
  const [error, setError] = useState<
    | "wallpaperStorageUnavailable"
    | "wallpaperReadError"
    | "wallpaperSaveError"
    | "wallpaperClearError"
  >();

  useEffect(() => {
    let current = true;
    void storedWallpaper().then(
      (saved) => {
        if (!current) return;
        setWallpaper(saved);
        setPending(null);
      },
      () => {
        if (!current) return;
        setError("wallpaperStorageUnavailable");
        setPending(null);
      },
    );
    return () => {
      current = false;
    };
  }, []);

  useEffect(() => {
    if (!wallpaper) return;
    const url = URL.createObjectURL(wallpaper.blob);
    document.body.style.setProperty("--wallpaper-image", `url("${url}")`);
    document.body.dataset.wallpaper = "";
    return () => {
      delete document.body.dataset.wallpaper;
      document.body.style.removeProperty("--wallpaper-image");
      URL.revokeObjectURL(url);
    };
  }, [wallpaper]);

  async function change(file: File | null) {
    if (pending) return;
    setPending(file ? "choose" : "clear");
    setError(undefined);
    let failure: "wallpaperReadError" | "wallpaperSaveError" | "wallpaperClearError" =
      "wallpaperReadError";
    try {
      const next = file && (await transcode(file));
      failure = file ? "wallpaperSaveError" : "wallpaperClearError";
      setWallpaper(await storedWallpaper(next));
    } catch {
      setError(failure);
    } finally {
      setPending(null);
    }
  }

  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        accept="image/*"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void change(file);
        }}
      />
      <div
        className={dragging ? "wallpaper-drop dragging" : "wallpaper-drop"}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          const file = event.dataTransfer.files[0];
          if (file) void change(file);
        }}
      >
        {wallpaper && (
          <WallpaperPeek
            details={`${wallpaper.width} × ${wallpaper.height} · ${wallpaper.blob.type.slice(6).toUpperCase()} · ${formatSize(wallpaper.originalSize)} → ${formatSize(wallpaper.blob.size)}`}
          />
        )}
        <button
          type="button"
          className="wallpaper-choose"
          disabled={!!pending}
          aria-busy={pending === "choose"}
          onClick={() => input.current?.click()}
        >
          {pending === "choose" ? (
            <Icon name="refresh" className="action-spinning" />
          ) : (
            !wallpaper && <Icon name="image" />
          )}
          {wallpaper ? tr("replaceWallpaper") : tr("chooseOrDropWallpaper")}
        </button>
        {wallpaper !== null && pending !== "read" && (
          <button
            type="button"
            className="wallpaper-clear"
            disabled={!!pending}
            aria-busy={pending === "clear"}
            aria-label={tr("clearWallpaper")}
            title={tr("clearWallpaper")}
            onClick={() => void change(null)}
          >
            {pending === "clear" ? (
              <Icon name="refresh" className="action-spinning" />
            ) : (
              <Icon name="trash" />
            )}
          </button>
        )}
        {wallpaper && (
          <div className="wallpaper-glass">
            <SegmentedControl
              className="glass-presets"
              label={tr("glassPresets")}
              values={presetValues}
              options={presetOptions}
              onChange={(preset) => updateGlass(glassPresetSettings(preset))}
            />
            <div className="glass-row glass-master">
              <label className="glass-label" htmlFor={`${idPrefix}-all`}>
                {tr("glassLabel")}
              </label>
              <input
                id={`${idPrefix}-all`}
                className="glass-slider"
                type="range"
                min={0}
                max={100}
                step={1}
                value={overall}
                aria-label={tr("glassTranslucency")}
                aria-valuetext={`${overall}%`}
                style={{ "--glass-range-progress": `${overall}%` } as CSSProperties}
                onChange={(event) => {
                  const value = Number(event.currentTarget.value);
                  updateGlass({ sidebar: value, chat: value, panel: value });
                }}
              />
              <output className="glass-value" htmlFor={`${idPrefix}-all`}>
                {uniform ? `${overall}%` : tr("glassCustom")}
              </output>
            </div>
            <div className="glass-regions">
              {GLASS_REGIONS.map((region) => {
                const value = glass[region];
                const id = `${idPrefix}-${region}`;
                return (
                  <div className="glass-row" key={region}>
                    <label className="glass-label" htmlFor={id}>
                      {regionLabels[region].label}
                    </label>
                    <input
                      id={id}
                      className="glass-slider"
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      value={value}
                      aria-label={regionLabels[region].ariaLabel}
                      aria-valuetext={`${value}%`}
                      style={{ "--glass-range-progress": `${value}%` } as CSSProperties}
                      onChange={(event) => {
                        const percent = Number(event.currentTarget.value);
                        updateGlass({ ...glass, [region]: percent });
                      }}
                    />
                    <output className="glass-value" htmlFor={id}>
                      {value}%
                    </output>
                  </div>
                );
              })}
            </div>
            {changed && (
              <div className="glass-actions">
                <button
                  type="button"
                  className="btn-inline btn-quiet glass-reset"
                  onClick={() => updateGlass(DEFAULT_GLASS_SETTINGS)}
                >
                  {tr("glassReset")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      {(pending === "read" || error) && (
        <span className="appearance-status" role="status">
          {tr(error ?? "loadingWallpaper")}
        </span>
      )}
    </>
  );
}

export function Appearance({
  controller,
  sidebarOpen,
}: {
  controller: ThemeController;
  sidebarOpen: boolean;
}) {
  const tr = useWorkspaceT();
  const theme = useSyncExternalStore(controller.subscribe, controller.get);
  const themes = [
    { value: "light", label: <Icon name="sun" />, title: tr("themeLight") },
    { value: "dark", label: <Icon name="moon" />, title: tr("themeDark") },
  ] as const;
  return (
    <SidebarPopover
      label={tr("appearance")}
      icon={theme === "dark" ? "moon" : "sun"}
      hint={tr("savedInBrowser")}
      sidebarOpen={sidebarOpen}
      className="appearance-popover"
      headerAction={
        <SegmentedControl
          className="appearance-theme"
          label={tr("themeLabel")}
          value={theme}
          options={themes}
          onChange={(next) => {
            if (controller.get() !== next) controller.toggle();
          }}
        />
      }
    >
      <LocalWallpaper />
    </SidebarPopover>
  );
}
