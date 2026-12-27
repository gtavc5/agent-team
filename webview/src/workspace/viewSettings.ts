export function readSetting(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeSetting(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private mode: the choice lasts for the session.
  }
}

// The server's recent list is shared across devices and deduplicated.
// Only count deliberate switches on this browser, not reloads or stream traffic.
export function readSwitches(): string[] {
  try {
    const ids: unknown = JSON.parse(readSetting("sessionSwitches") ?? "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function rememberSwitch(id: string) {
  writeSetting("sessionSwitches", JSON.stringify([id, ...readSwitches()].slice(0, 64)));
}
