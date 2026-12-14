import { WallpaperPeek } from "./WallpaperPeek";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { formatSize } from "../ui/format";
import { Icon } from "../ui/Icon";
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

const themes = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;
const translucencies = [
  { value: "airy", label: "Airy" },
  { value: "standard", label: "Standard" },
  { value: "focused", label: "Focused" },
] as const;
const setting = "yaat-glass";

function LocalWallpaper() {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [wallpaper, setWallpaper] = useState<Wallpaper | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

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
        setError("Wallpaper storage unavailable.");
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
    let failure = "Could not read image. Choose another file.";
    try {
      const next = file && (await transcode(file));
      failure = file
        ? "Could not save wallpaper in this browser."
        : "Could not clear saved wallpaper.";
      setWallpaper(await storedWallpaper(next));
    } catch {
      setWallpaper(null);
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="appearance-group">
      <span className="wallpaper-heading">Local wallpaper{wallpaper && <WallpaperPeek />}</span>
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
      <button
        type="button"
        className={dragging ? "wallpaper-drop dragging" : "wallpaper-drop"}
        disabled={busy}
        onClick={() => input.current?.click()}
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
        <Icon name="image" />
        Choose or drop an image
      </button>
      <span role="status" className="wallpaper-info tnum">
        {busy
          ? "Loading…"
          : error ||
            (wallpaper ? (
              <>
                <strong>
                  {formatSize(wallpaper.originalSize)} → {formatSize(wallpaper.blob.size)}
                </strong>
                {wallpaper.width} × {wallpaper.height} ·{" "}
                {wallpaper.blob.type.slice(6).toUpperCase()}
              </>
            ) : (
              "No wallpaper"
            ))}
      </span>
      <button
        type="button"
        className="wallpaper-clear"
        disabled={busy || (!wallpaper && !error)}
        onClick={() => void change(null)}
      >
        Clear wallpaper
      </button>
    </div>
  );
}

export function Appearance({
  controller,
  sidebarOpen,
}: {
  controller: ThemeController;
  sidebarOpen: boolean;
}) {
  const theme = useSyncExternalStore(controller.subscribe, controller.get);
  const [glass, setGlass] = useState(() => {
    const saved = readSetting(setting);
    return translucencies.find(({ value }) => value === saved)?.value ?? "standard";
  });
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    document.body.dataset.glass = glass;
    return () => {
      delete document.body.dataset.glass;
    };
  }, [glass]);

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
        title="Appearance"
        aria-label="Appearance"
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
          aria-label="Appearance"
          onToggle={(event) => setOpen(event.newState === "open")}
        >
          <header>
            <div>
              <h2>Appearance</h2>Saved only in this browser
            </div>
            <button
              type="button"
              aria-label="Close appearance"
              popoverTarget={id}
              popoverTargetAction="hide"
            >
              <Icon name="close" />
            </button>
          </header>
          <div className="appearance-group">
            <span>Theme</span>
            <SegmentedControl
              label="Theme"
              value={theme}
              options={themes}
              onChange={(next) => {
                if (controller.get() !== next) controller.toggle();
              }}
            />
          </div>
          <LocalWallpaper />
          <div className="appearance-group">
            <span>Glass translucency</span>
            <SegmentedControl
              label="Glass translucency"
              value={glass}
              options={translucencies}
              onChange={(next) => {
                setGlass(next);
                writeSetting(setting, next);
              }}
            />
          </div>
        </section>,
        document.body,
      )}
    </>
  );
}
