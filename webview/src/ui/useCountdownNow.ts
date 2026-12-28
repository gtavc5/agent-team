import { useEffect, useState } from "react";

export function useCountdownNow(expiresAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (now >= expiresAt) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(1000, expiresAt - now));
    return () => clearTimeout(timer);
  }, [expiresAt, now]);
  return now;
}

export function formatDialogCountdown(
  expiresAt: number,
  now: number,
): {
  label: string;
  expired: boolean;
} {
  const remainingMs = Math.max(0, expiresAt - now);
  if (remainingMs === 0) return { label: "Expired", expired: true };
  return { label: `${Math.ceil(remainingMs / 1000)}s left`, expired: false };
}
