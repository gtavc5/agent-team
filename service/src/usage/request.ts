import type { MemoryUsageFilters, UsageFilters, UsageGranularity } from "../../../shared/usage";

export type UsageRequest = { filters: UsageFilters; refresh?: true };
export type MemoryUsageRequest = { filters: MemoryUsageFilters; refresh?: true };
const DAY = 86_400_000;

const USAGE_CONTROL_CHAR = /\p{Cc}/u;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function isValidUsageFilterValue(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 256 &&
    !USAGE_CONTROL_CHAR.test(value) &&
    !hasLoneSurrogate(value)
  );
}

export function validateUsageChannels(channels: readonly string[]): void {
  if (
    channels.length === 0 ||
    channels.join(",").length > 256 ||
    new Set(channels).size !== channels.length ||
    channels.some(
      (channel) =>
        !isValidUsageFilterValue(channel) || channel.trim() !== channel || channel.includes(","),
    )
  )
    throw new RangeError("Invalid channel filter");
}

function parseUsageTimestamp(value: string): number {
  const ms = Number(value);
  if (!/^\d+$/.test(value) || !Number.isFinite(new Date(ms).getTime()))
    throw new RangeError("Expected Unix milliseconds within the UTC date range");
  return ms;
}

function parseUsageWindow(
  params: URLSearchParams,
  allowedKeys: readonly string[],
  now: number,
): { since: number; until: number; granularity: UsageGranularity; refresh?: true } {
  const allowed = new Set(allowedKeys);
  // Delete each allowed key as it is seen so duplicate query parameters fail closed.
  for (const [key, value] of params) {
    if (!allowed.delete(key) || !isValidUsageFilterValue(value))
      throw new RangeError("Invalid usage filter");
  }

  const start = params.get("since");
  const end = params.get("until");
  const range = params.get("range") ?? "30d";
  if (!["24h", "7d", "30d", "90d"].includes(range)) throw new RangeError("Invalid usage range");
  let since: number, until: number;
  let defaultHourly: boolean;
  if (start !== null) {
    if (params.has("range") || end === null)
      throw new RangeError("Custom usage windows require since and until without a preset");
    since = parseUsageTimestamp(start);
    until = parseUsageTimestamp(end);
    if (since >= until) throw new RangeError("Invalid usage window");
    defaultHourly = until - since <= 7 * DAY;
  } else {
    defaultHourly = range === "24h";
    // Include the current partial bucket in unpinned preset windows.
    const boundary = params.get("granularity") === "hour" || defaultHourly ? DAY / 24 : DAY;
    until = end === null ? (Math.floor(now / boundary) + 1) * boundary : Number(end);
    if (end !== null && (!/^\d{1,13}$/.test(end) || until <= 0))
      throw new RangeError("Expected an exclusive Unix millisecond end");
    since = until - (range === "24h" ? DAY : parseInt(range, 10) * DAY);
  }
  const granularity = params.get("granularity") ?? (defaultHourly ? "hour" : "day");
  if (granularity !== "hour" && granularity !== "day") throw new RangeError("Invalid bucket size");
  if (granularity === "hour" && until - since > 7 * DAY)
    throw new RangeError("Hourly range too long");
  if (params.has("refresh") && params.get("refresh") !== "1")
    throw new RangeError("Invalid refresh");

  return {
    since,
    until,
    granularity,
    ...(params.has("refresh") && { refresh: true }),
  };
}

/** Windows use [since, until). A preset can pin its exclusive end with `until`. */
export function parseUsageRequest(params: URLSearchParams, now = Date.now()): UsageRequest {
  const { since, until, granularity, refresh } = parseUsageWindow(
    params,
    [
      "range",
      "granularity",
      "refresh",
      "since",
      "until",
      "source",
      "channel",
      "channels",
      "model",
      "workspace",
      "workspaceId",
      "session",
      "turn",
    ],
    now,
  );
  const source = params.get("source");
  if (source !== null && source !== "pi" && source !== "acp" && source !== "codex")
    throw new RangeError("Invalid backend source");

  const filters: UsageFilters = {
    since,
    granularity,
    until,
    ...(source && { source }),
  };
  for (const key of ["channel", "model", "workspace", "workspaceId", "session", "turn"] as const) {
    const value = params.get(key);
    if (value !== null) filters[key] = value;
  }

  const channels = params.get("channels");
  if (channels !== null) {
    if (filters.channel !== undefined) throw new RangeError("Conflicting channel filters");
    filters.channels = channels.split(",");
    validateUsageChannels(filters.channels);
  }

  return {
    filters,
    ...(refresh && { refresh }),
  };
}

export function parseMemoryUsageRequest(
  params: URLSearchParams,
  now = Date.now(),
): MemoryUsageRequest {
  const { since, until, granularity, refresh } = parseUsageWindow(
    params,
    ["range", "granularity", "refresh", "since", "until"],
    now,
  );
  return {
    filters: { since, until, granularity },
    ...(refresh && { refresh }),
  };
}
