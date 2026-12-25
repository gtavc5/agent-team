// A reset is evidence only for a future instant; transport hints do not authorize replay.
export type TurnLimit = { resetsAt: number; refusalText?: string };

export function futureReset(seconds: unknown) {
  if (typeof seconds === "number" && seconds > Date.now() / 1000 && seconds <= 8.64e12)
    return seconds;
}

export function headerReset(headers: Record<string, string | string[] | undefined>) {
  function delta(s: unknown, unitsPerSecond = 1) {
    if (typeof s === "string" && /^\d+(?:\.\d+)?$/.test(s))
      return futureReset(Date.now() / 1000 + Number(s) / unitsPerSecond);
  }
  const retry = headers["retry-after"];
  const date = typeof retry === "string" && /^[A-Z][a-z]{2}, /.test(retry) && Date.parse(retry);
  return (
    delta(headers["retry-after-ms"], 1000) ??
    delta(retry) ??
    futureReset(Number(date) / 1000) ??
    futureReset(Number(headers["anthropic-ratelimit-unified-reset"])) ??
    delta(headers["ratelimit-reset"])
  );
}

export const isRateLimitError = (error: string) =>
  /\b(?:429|rate[ _-]limit(?:ed|_exceeded|_error)?|usage[ _-]limit(?:_reached)?|model_cooldown|too many requests)\b/i.test(
    error,
  );

export const notRecoverable = (s: string) =>
  /\b(?:401|403|unauthenticated|unauthorized|forbidden|permission[ _-]denied|entitlement|billing|insufficient[ _-]quota|usage[ _-]not[ _-]included|invalid[ _-]api[ _-]key)\b/i.test(
    s,
  );
