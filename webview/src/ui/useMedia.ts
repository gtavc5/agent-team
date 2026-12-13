import { useSyncExternalStore } from "react";

export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      const mediaQuery = typeof window !== "undefined" ? window.matchMedia?.(query) : undefined;
      mediaQuery?.addEventListener?.("change", onStoreChange);
      return () => mediaQuery?.removeEventListener?.("change", onStoreChange);
    },
    () => typeof window !== "undefined" && window.matchMedia?.(query).matches === true,
    () => false,
  );
}
