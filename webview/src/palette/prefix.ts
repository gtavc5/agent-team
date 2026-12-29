export type Picker = "session" | "agent" | "project";
export type Category = "Archived" | "Issues" | "Files" | "Actions";
// Alfred-style quick prefixes at the start of the query (after any @project scope).
type QuickPrefix =
  | { kind: "category"; category: Category; rest: string }
  | { kind: "picker"; picker: Picker; rest: string };

export function matchQuickPrefix(text: string): QuickPrefix | null {
  if (text.startsWith("'")) return { kind: "category", category: "Files", rest: text.slice(1) };
  if (/^f\s/.test(text)) return { kind: "category", category: "Files", rest: text.slice(2) };
  if (/^i\s/.test(text)) return { kind: "category", category: "Issues", rest: text.slice(2) };
  if (/^a\s/.test(text)) return { kind: "category", category: "Archived", rest: text.slice(2) };
  if (/^s\s/.test(text)) return { kind: "picker", picker: "session", rest: text.slice(2) };
  return null;
}
