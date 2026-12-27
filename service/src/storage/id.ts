/** Generate a non-secret correlation or record ID. Never use for tokens, keys, or credentials. */
export function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
