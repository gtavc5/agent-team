import type { MemoryCard, MemoryCardCreate } from "../../../shared/memory";

export function normalizedMemoryText(text: string): string {
  return text
    .normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/\S+/gu, (word) =>
      /[\/\\_`@=]|\p{Ll}\p{Lu}/u.test(word) ? word : word.toLowerCase(),
    );
}

export function memoryDurability(card: Pick<MemoryCardCreate, "track" | "durability">) {
  return card.durability?.trim().toLowerCase() || (card.track === "fact" ? "stable" : "permanent");
}

export function sameMemoryObservation(a: MemoryCardCreate, b: MemoryCard) {
  // A plain memory_save carries no observation at all. Repeating an existing
  // dated card verbatim does not establish a new date or a change in durability.
  if (!a.durability && !a.asOf && !a.asOfRange && !a.sourceSentAt) return true;
  const durability = memoryDurability(a);
  if (durability !== memoryDurability(b)) return false;
  if (a.asOf || a.asOfRange || b.asOf || b.asOfRange)
    return (a.asOfRange || a.asOf) === (b.asOfRange || b.asOf);
  if (durability === "stable" || durability === "permanent") return true;
  return (
    !!a.sourceSentAt && a.sourceSentAt === b.sourceSentAt && (a.sourceTz ?? null) === b.sourceTz
  );
}

export type MemoryCandidateVersion = Pick<MemoryCard, "id" | "version">;
export type MemoryResolution =
  | {
      kind: "add" | "addition";
      card: MemoryCardCreate;
      preserveInactive: boolean;
      related?: MemoryCandidateVersion;
    }
  | { kind: "duplicate"; existing: MemoryCandidateVersion }
  | { kind: "replace"; card: MemoryCardCreate; existing: MemoryCandidateVersion }
  | { kind: "archive"; existing: MemoryCandidateVersion }
  | { kind: "skip"; stale?: true };
