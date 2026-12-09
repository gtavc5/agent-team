export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function errorCode(error: unknown): string | number | undefined {
  if (isRecord(error) && (typeof error.code === "string" || typeof error.code === "number"))
    return error.code;
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class CliError extends Error {
  readonly code: string;
  readonly nextCommand?: string;
  constructor(message: string, code = "ERROR", nextCommand?: string) {
    super(message);
    this.code = code;
    this.nextCommand = nextCommand;
  }
}

export function emit(
  json: boolean,
  payload: Record<string, unknown>,
  human: string | Array<string | false | null | undefined>,
  stream: "stdout" | "stderr" = "stdout",
): void {
  const flat = (Array.isArray(human) ? human : [human])
    .filter((l): l is string => Boolean(l))
    .flatMap((l) => l.split("\n"));
  const text = json
    ? JSON.stringify(payload)
    : (flat.length <= 20 ? flat : [...flat.slice(0, 19), "... (pass --json for full output)"]).join(
        "\n",
      );
  (stream === "stderr" ? console.error : console.log)(text);
}
