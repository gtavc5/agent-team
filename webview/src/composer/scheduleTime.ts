import { isZh } from "../ui/i18n";
import { formatScheduleTime } from "../ui/format";
export { formatScheduleTime };

const MINUTE = 60_000;
const pad = (n: number) => String(n).padStart(2, "0");

// datetime-local has no offset. Keep the instant separately for programmatic choices (which
// may also have seconds), and discard it as soon as the user edits the wall clock.
export interface ScheduleTime {
  wall: string;
  pinned?: number;
  occurrence?: number;
}

function localMinute(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export type SchedulePreset = "default" | "15m" | "hour" | "3h" | "tomorrow";

export function schedulePreset(pick: SchedulePreset, now = Date.now()): ScheduleTime {
  let pinned: number;
  if (pick === "15m") pinned = now + 15 * MINUTE;
  else if (pick === "hour") pinned = now + 60 * MINUTE;
  else if (pick === "3h") pinned = now + 180 * MINUTE;
  else if (pick === "tomorrow") {
    const today = new Date(now);
    pinned = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 9).getTime();
  } else {
    // Round on the instant timeline: setting local minutes could select the *earlier* occurrence.
    pinned = (Math.ceil(now / MINUTE) + 15) * MINUTE;
    while (new Date(pinned).getMinutes() % 15 !== 0) pinned += MINUTE;
  }
  return { wall: localMinute(new Date(pinned)), pinned };
}

export function localOccurrences(wall: string): number[] {
  if (!wall) return [];
  const first = new Date(wall);
  // Date shifts a missing spring wall time forward and chooses the first occurrence in a fold.
  if (!Number.isFinite(+first) || localMinute(first) !== wall) return [];
  const nextDay = new Date(+first + 24 * 60 * MINUTE);
  const shift = nextDay.getTimezoneOffset() - first.getTimezoneOffset();
  const second = +first + shift * MINUTE;
  return shift > 0 && localMinute(new Date(second)) === wall ? [+first, second] : [+first];
}

export function utcOffset(instant: number): string {
  const minutes = -new Date(instant).getTimezoneOffset();
  const absolute = Math.abs(minutes);
  return `UTC${minutes < 0 ? "−" : "+"}${Math.floor(absolute / 60)}${absolute % 60 ? `:${pad(absolute % 60)}` : ""}`;
}

// Compact time for the composer trigger: just the clock time when today,
// full short date+time via formatScheduleTime when on another local day.
export function formatNextScheduleTime(instant: number, now = Date.now()): string {
  const target = new Date(instant);
  const ref = new Date(now);
  if (
    target.getFullYear() === ref.getFullYear() &&
    target.getMonth() === ref.getMonth() &&
    target.getDate() === ref.getDate()
  ) {
    return new Intl.DateTimeFormat(isZh() ? "zh-CN" : undefined, { timeStyle: "short" }).format(
      instant,
    );
  }
  return formatScheduleTime(instant);
}
