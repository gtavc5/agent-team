import type { FrameCapture } from "../media/previewSelection";
import type { ViewportFacts } from "../ui/viewportFacts";
export interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface NormalizedCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RegionElementDump {
  selector: string;
  tag: string;
  id?: string;
  classes: string[];
  ariaLabel?: string;
  role?: string;
  text?: string;
  rect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  styles: {
    display: string;
    position: string;
    zIndex: string;
    overflow: string;
    padding: string;
    margin: string;
    borderRadius: string;
    color: string;
    backgroundColor: string;
    fontSize: string;
    pointerEvents: string;
    opacity: string;
  };
}

export interface RegionDomDump {
  capturedAt: string;
  url: string;
  userAgent: string;
  viewport: ViewportFacts;
  window: { innerWidth: number; innerHeight: number; devicePixelRatio: number };
  surface: string;
  box: ViewportRect;
  crop: NormalizedCrop;
  elements: RegionElementDump[];
  html: string[];
  previews?: Omit<FrameCapture, "file">[];
}

export interface RegionMeta {
  surface: string;
  crop: NormalizedCrop;
  file?: File;
  viewportRect?: ViewportRect;
  scrollAnchor?: {
    host: WeakRef<Element>;
    left: number;
    top: number;
    row?: { messageId: string; asideId?: string; path: string };
  };
  messageRect?: { left: number; top: number; width: number; height: number };
  dump?: RegionDomDump;
}
