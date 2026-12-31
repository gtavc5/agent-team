import { useMemoryT } from "../ui/i18n/memory";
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
  const t = useMemoryT();
  const activeThisTurn = memory?.entries.filter((entry) => entry.action !== "revoked").length ?? 0;
  const carried =
    memory?.carried !== undefined
      ? memory.carried
      : Math.max(0, (memory?.active ?? 0) - activeThisTurn);
  return (
    <>
      <section>
        <h3>{t(context?.estimated ? "estimate" : "usage")}</h3>
        <p className="tnum">{usage}</p>
      </section>
      {memory && (
        <section>
          <h3>{t("recall")}</h3>
          <p>
            {t(
              memory.entries.length === 0
                ? "unchanged"
                : memory.entries.length === 12
                  ? "latest"
                  : "turn",
            )}
          </p>
          {memory.entries.length > 0 && (
            <ul>
              {memory.entries.map((entry) => (
                <li key={entry.cardId}>
                  <span>{entry.title || t("untitled")}</span>
                  <span className="reply-memory-action">{t(entry.action)}</span>
                </li>
              ))}
            </ul>
          )}
          {carried > 0 && (
            <p>
              {t(
                memory.carried === undefined && memory.entries.length === 12
                  ? "carriedMax"
                  : "carried",
                { count: carried, unit: t(carried === 1 ? "card" : "cardPlural") },
              )}
            </p>
          )}
          {memory.fallback && (
            <p className="reply-memory-fallback">
              {t(memory.fallback === "timeout" ? "timeout" : "unavailable", {
                time: memory.vectorMs != null ? ` (${memory.vectorMs} ms)` : "",
              })}
            </p>
          )}
        </section>
      )}
      <button type="button" className="btn-inline" onClick={onOpenMemory}>
        {t("open")}
      </button>
    </>
  );
}
