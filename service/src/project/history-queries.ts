import type { EntryInfo, EntryText, SessionRow, SqlValue } from "../workspace/history-index";
import type { HistoryService } from "../workspace/history-service";

// A long result must tell the reader where to resume, including inside a single line.
const LINE_CAP = 4000;
const OUTPUT_CAP = 60_000;
const CELL_CAP = 1000;
const SQL_ROWS = 200;

export function entryLabel(e: Pick<EntryInfo, "kind" | "role" | "tool" | "depth">): string {
  const what =
    e.kind === "said" ? `said by ${e.role ?? "?"}` : e.tool ? `${e.kind} ${e.tool}` : e.kind;
  return e.depth > 0 ? `${what}, in a subagent` : what;
}

export function entryHeader(e: EntryInfo, name: string | undefined): string {
  return `#${e.entry} · ${e.session} "${name ?? "?"}" · ${new Date(e.ts).toISOString()} · ${entryLabel(e)} · message ${e.message}`;
}

export function formatEntryPage(e: EntryText, name: string, fromChar: number): string {
  if (e.lines.length === 0) return `#${e.entry} has ${e.lineCount} lines`;
  const out: string[] = [];
  let size = 0;
  for (const [i, line] of e.lines.entries()) {
    const n = e.from + i;
    const offset = i === 0 ? fromChar : 0;
    const piece =
      line.length > LINE_CAP
        ? `${line.slice(0, LINE_CAP)}…(the line goes on: from_line ${n} from_char ${offset + LINE_CAP})`
        : line;
    if (out.length && size + piece.length > OUTPUT_CAP) break;
    out.push(`${n}: ${piece}`);
    size += piece.length;
  }
  const last = e.from + out.length - 1;
  return [
    `${entryHeader(e, name)} — lines ${e.from}–${last} of ${e.lineCount}`,
    ...out,
    ...(last < e.lineCount ? [`(more: from_line ${last + 1})`] : []),
  ].join("\n");
}

export async function queryHistoryTable(
  history: HistoryService,
  query: string,
  sessions: SessionRow[],
): Promise<string> {
  const r = await history.sql(query, sessions, SQL_ROWS);
  if (r.rows.length === 0) return "(no rows)";
  const cell = (v: SqlValue): string => {
    if (v == null) return "NULL";
    const t = String(v).replace(/\t/g, "  ").replace(/\n/g, "\\n");
    return t.length > CELL_CAP ? `${t.slice(0, CELL_CAP)}…(${t.length - CELL_CAP} more)` : t;
  };
  return [
    r.columns.join("\t"),
    ...r.rows.map((row) => r.columns.map((c) => cell(row[c])).join("\t")),
    `(${r.rows.length} rows${r.truncated ? `, stopped at ${SQL_ROWS}: narrow it or page with limit/offset` : ""})`,
  ].join("\n");
}
