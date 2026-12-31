import type { Message } from "../domain/client";

export function ReplyContextPopoverBody({
  usage,
  context,
  memory,
  onOpenMemory,
}: Pick<Message, "context" | "memory"> & {
  usage: string;
  onOpenMemory: () => void;
}) {
  const activeThisTurn = memory?.entries.filter((entry) => entry.action !== "revoked").length ?? 0;
  const carried =
    memory?.carried !== undefined
      ? memory.carried
      : Math.max(0, (memory?.active ?? 0) - activeThisTurn);
  return (
    <>
      <section>
        <h3>Context{context?.estimated ? " estimate" : " usage"}</h3>
        <p className="tnum">{usage}</p>
      </section>
      {memory && (
        <section>
          <h3>Memory recall for this reply</h3>
          <p>
            This turn
            {memory.entries.length === 0
              ? ": no changes"
              : memory.entries.length === 12
                ? " (latest 12)"
                : ""}
          </p>
          {memory.entries.length > 0 && (
            <ul>
              {memory.entries.map((entry) => (
                <li key={entry.cardId}>
                  <span>{entry.title || "Untitled memory"}</span>
                  <span className="reply-memory-action">{entry.action}</span>
                </li>
              ))}
            </ul>
          )}
          {carried > 0 && (
            <p>
              Carried: {memory.carried === undefined && memory.entries.length === 12 && "up to "}
              {carried} {carried === 1 ? "card" : "cards"}
            </p>
          )}
          {memory.fallback && (
            <p className="reply-memory-fallback">
              Text search only — semantic search{" "}
              {memory.fallback === "timeout" ? "timed out" : "unavailable"}
              {memory.vectorMs != null && ` (${memory.vectorMs} ms)`}.
            </p>
          )}
        </section>
      )}
      <button type="button" className="btn-inline" onClick={onOpenMemory}>
        Open Memory
      </button>
    </>
  );
}
