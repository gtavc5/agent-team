// Optional inputs and best-effort evidence have no value when decoding fails.
export function optional<T, R = undefined>(
  read: () => T,
  onError?: (error: NodeJS.ErrnoException) => R,
) {
  try {
    return read();
  } catch (error) {
    return onError?.(error as NodeJS.ErrnoException);
  }
}

export const parseJson = <T = unknown>(text: string) => optional(() => JSON.parse(text) as T);
export type Row = Record<string, unknown>;
export const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

// pi-subagents progress.tokens accumulates input + output, excluding cache traffic.
export function childTokens(usage: Row) {
  const input = count(usage.input),
    output = count(usage.output);
  return input == null || output == null ? undefined : count(input + output);
}

export const row = (v: unknown): Row => (v && typeof v === "object" ? (v as Row) : {});
export const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.map(row) : []);
export const string = (v: unknown) => (typeof v === "string" ? v : undefined);

// User evidence contains only text; tool results retain a visible placeholder for other blocks.
export function contentText(content: unknown, tool = false): string {
  if (typeof content === "string") return content;
  const block = ({ type, text }: Row) =>
    type === "text" ? string(text) : tool ? `[${string(type) || "content"}]` : "";
  return rows(content)
    .map(block)
    .join(tool ? "\n" : "");
}

export const childKey = ({ childId, workflowKey, runId }: Row, index: number) =>
  string(childId) || string(workflowKey) || string(runId) || `step:${index}`;
