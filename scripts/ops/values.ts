export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function errorCode(error: unknown): string | number | undefined {
  if (isRecord(error) && (typeof error.code === "string" || typeof error.code === "number"))
    return error.code;
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
