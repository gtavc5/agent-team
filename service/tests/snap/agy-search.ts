export const summary =
  "Status **418** is reserved as Unused.\n\nSources:\n[1] [httpwg.org](https://httpwg.org)";
export function searchLog(query: string, body = summary, at = Date.now()) {
  return (
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: new Date(at).toISOString(),
      content: [
        "Created At: 2026-12-21T01:31:34+08:00",
        "Completed At: 2026-12-21T01:31:39+08:00",
        `The search for "${query}" returned the following summary:`,
        body,
      ].join("\n"),
    }) + "\n"
  );
}
