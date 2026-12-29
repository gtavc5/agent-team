import { lazy, Suspense, useEffect, useState } from "react";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";
import type { DesktopAnchor, RailProps } from "./TurnRail";

const TurnRail = lazy(() => import("./TurnRail"));

// Only surface the desktop time machine when a couple of scrolls cannot span the chat.
const DESKTOP_MIN_SCREENS = 4.5;

export function TimeMachineRail(props: RailProps) {
  const { column, lane, scroller, workspace } = props;
  const phone = useMedia(PHONE);
  const touch = useMedia("(any-pointer: coarse)");
  const [anchor, setAnchor] = useState<DesktopAnchor | null>(null);
  // Passive effect runs after ancestor column/lane refs are attached on initial mount.
  useEffect(() => {
    if (phone) {
      setAnchor(null);
      return;
    }
    const host = scroller.current;
    const laneEl = lane.current;
    const columnEl = column.current;
    if (!host || !laneEl || !columnEl || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const col = columnEl.getBoundingClientRect();
      const laneBox = laneEl.getBoundingClientRect();
      const scrollBox = host.getBoundingClientRect();
      const rightRoom = col.right - laneBox.right;
      const height = Math.round(scrollBox.height - 32);
      const tall = host.scrollHeight >= host.clientHeight * DESKTOP_MIN_SCREENS;
      if (rightRoom < 36 || height < 96) {
        setAnchor((prev) => (prev === null ? prev : null));
        return;
      }
      const next: DesktopAnchor = {
        left: Math.round(laneBox.right - col.left),
        top: Math.round(scrollBox.top - col.top + 16),
        height,
        tall,
      };
      setAnchor((prev) =>
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.height === next.height &&
        prev.tall === next.tall
          ? prev
          : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(columnEl);
    observer.observe(laneEl);
    observer.observe(host);
    if (host.firstElementChild) observer.observe(host.firstElementChild);
    return () => observer.disconnect();
  }, [column, lane, scroller, phone, touch, workspace.messages.length]);
  if (!workspace.messagesLoaded) return null;
  if (phone) {
    return touch ? (
      <Suspense fallback={null}>
        <TurnRail {...props} phone anchor={null} />
      </Suspense>
    ) : null;
  }
  if (!anchor || (!workspace.hasMore && !workspace.hasNewer && !anchor.tall)) return null;
  return (
    <Suspense fallback={null}>
      <TurnRail {...props} phone={false} anchor={anchor} />
    </Suspense>
  );
}
