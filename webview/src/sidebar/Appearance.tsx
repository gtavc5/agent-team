import { WallpaperPeek } from "./WallpaperPeek";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { formatSize } from "../ui/format";
import { Icon } from "../ui/Icon";
import { useWorkspaceT } from "../ui/i18n/workspace";
import { SegmentedControl } from "../ui/SegmentedControl";
import { readSetting, writeSetting } from "../workspace/viewSettings";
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

const translucencyValues = ["airy", "standard", "focused"] as const;
const setting = "yaat-glass";

function LocalWallpaper() {
  const tr = useWorkspaceT();
  const [glass, setGlass] = useState(() => {
    const saved = readSetting(setting);
    return translucencyValues.find((value) => value === saved) ?? "standard";
  });
  useEffect(() => {
    document.body.dataset.glass = glass;
    return () => {
      delete document.body.dataset.glass;
    };
  }, [glass]);

  const translucencies = [
    { value: "airy", label: tr("glassAiry") },
    { value: "standard", label: tr("glassStandard") },
    { value: "focused", label: tr("glassFocused") },
  ] as const;

  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  // An unreadable record may still need to be cleared. Only null means empty.
  const [wallpaper, setWallpaper] = useState<Wallpaper | null>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<
    | ""
    | "wallpaperStorageUnavailable"
    | "wallpaperReadError"
    | "wallpaperSaveError"
    | "wallpaperClearError"
  >("");

  useEffect(() => {
    let current = true;
    void storedWallpaper().then(
      (saved) => {
        if (!current) return;
        setWallpaper(saved);
        setBusy(false);
      },
      () => {
        if (!current) return;
        setError("wallpaperStorageUnavailable");
        setBusy(false);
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
    if (busy) return;
    setBusy(true);
    setError("");
    let failure: "wallpaperReadError" | "wallpaperSaveError" | "wallpaperClearError" =
      "wallpaperReadError";
    try {
      const next = file && (await transcode(file));
      failure = file ? "wallpaperSaveError" : "wallpaperClearError";
      setWallpaper(await storedWallpaper(next));
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="appearance-group">
        <span>{tr("localWallpaper")}</span>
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
            disabled={busy}
            onClick={() => input.current?.click()}
          >
            {wallpaper ? (
              tr("replaceWallpaper")
            ) : (
              <>
                <Icon name="image" /> {tr("chooseOrDropImage")}
              </>
            )}
          </button>
          {(wallpaper || (wallpaper === undefined && error)) && (
            <button
              type="button"
              className="wallpaper-clear"
              disabled={busy}
              aria-label={tr("clearWallpaper")}
              title={tr("clearWallpaper")}
              onClick={() => void change(null)}
            >
              <Icon name="trash" />
            </button>
          )}
        </div>
        {(busy || error) && (
          <span role="status">{busy ? tr("loadingWallpaper") : error ? tr(error) : null}</span>
        )}
      </div>
      {wallpaper && (
        <div className="appearance-group">
          <span>{tr("glassLabel")}</span>
          <SegmentedControl
            label={tr("glassTranslucency")}
            value={glass}
            options={translucencies}
            onChange={(next) => {
              setGlass(next);
              writeSetting(setting, next);
            }}
          />
        </div>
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
    { value: "light", label: tr("themeLight") },
    { value: "dark", label: tr("themeDark") },
  ] as const;
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  // Keep the top-layer popover attached to its trigger through keyboard collapse and resize.
  useEffect(() => {
    if (!open || !trigger.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) panel.current?.hidePopover();
    });
    observer.observe(trigger.current);
    // Native Escape dismisses the popover. Keep any debug strip beneath it open.
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) event.stopPropagation();
    };
    window.addEventListener("keydown", escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("keydown", escape, true);
    };
  }, [open]);
  useEffect(() => {
    if (!sidebarOpen) panel.current?.hidePopover();
  }, [sidebarOpen]);

  return (
    <>
      <button
        type="button"
        ref={trigger}
        title={tr("appearance")}
        aria-label={tr("appearance")}
        aria-expanded={open}
        popoverTarget={id}
      >
        <Icon name={theme === "dark" ? "moon" : "sun"} />
      </button>
      {createPortal(
        <section
          id={id}
          className="appearance-popover"
          ref={panel}
          popover="auto"
          aria-label={tr("appearance")}
          onToggle={(event) => setOpen(event.newState === "open")}
        >
          <header>
            <h2 title={tr("savedInBrowser")}>{tr("appearance")}</h2>
            <button
              type="button"
              aria-label={tr("closeAppearance")}
              popoverTarget={id}
              popoverTargetAction="hide"
            >
              <Icon name="close" />
            </button>
          </header>
          <div className="appearance-group">
            <span>{tr("themeLabel")}</span>
            <SegmentedControl
              label={tr("themeLabel")}
              value={theme}
              options={themes}
              onChange={(next) => {
                if (controller.get() !== next) controller.toggle();
              }}
            />
          </div>
          <LocalWallpaper />
        </section>,
        document.body,
      )}
    </>
  );
}
