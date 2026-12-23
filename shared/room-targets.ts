export interface RoomAgent {
  id: string;
  name: string;
  isDefault: boolean;
}

export type DiscussionRounds = 0 | 1 | 2;

export type DiscussionLabel =
  | { kind: "review"; round: number; rounds: 1 | 2 }
  | { kind: "synthesis" }
  | { kind: "relay"; from: string; hop: number; limitReached?: true };

export const MAX_PEER_RELAY_HOPS = 2;

export function discussionRounds(value: unknown): DiscussionRounds {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value >= 2 ? 2 : value >= 1 ? 1 : 0;
}

export function defaultRoomAgent<T extends RoomAgent>(agents: readonly T[]): T | null {
  return agents.find((a) => a.isDefault) ?? agents[0] ?? null;
}

// Mask code and block quotes without moving offsets or turning a suffix into a new token.
export function roomProse(text: string): string {
  let fence: { char: string; length: number } | undefined;
  const mask = (code: string) => code.replace(/[^\r\n]/g, "\0");
  return text
    .split("\n")
    .map((line) => {
      if (fence) {
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line.trimEnd());
        if (close && close[1][0] === fence.char && close[1].length >= fence.length)
          fence = undefined;
        return mask(line);
      }
      if (line.trimStart().startsWith(">")) return mask(line);
      const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
      if (!run) return line;
      fence = { char: run[1][0], length: run[1].length };
      return mask(line);
    })
    .join("\n")
    .replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, mask);
}

const roomMention = /(?<![A-Za-z0-9._%+\-])[@＠]([^\s\0]+)/g;

export function firstMention(text: string): string | undefined {
  return roomProse(text).matchAll(roomMention).next().value?.[1];
}

export function isAllMention(name: string): boolean {
  return /^(all|全体)$/i.test(name);
}

export function parseRoomTargets<T extends RoomAgent>(text: string, agents: readonly T[]) {
  const targets = new Set<T>();
  let firstExplicit: T | undefined;
  let first: string | undefined;
  let singleClean = text;
  let clean = "";
  let offset = 0;
  const prose = roomProse(text);
  const labels = [...new Set(agents.flatMap((a) => [a.name, a.id]).filter(Boolean))].sort((a, b) =>
    b.length - a.length,
  );
  const opener = /(?<![A-Za-z0-9._%+\-])[@＠]/g;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(prose))) {
    const at = m.index;
    const nameStart = at + 1;
    const token = prose.slice(nameStart).match(/^[^\s\0]+/)?.[0] ?? "";
    if (!token) continue;
    const lower = token.toLowerCase();
    const boundary = (len: number) =>
      !/[A-Za-z0-9_\-/]/.test(token[len] ?? "");
    let name: string | undefined;
    let matched: T | undefined;
    let all = false;
    for (const alias of ["全体", "all"]) {
      if (lower.startsWith(alias) && boundary(alias.length)) {
        all = true;
        name = token.slice(0, alias.length);
        break;
      }
    }
    if (name === undefined) {
      for (const label of labels) {
        if (!lower.startsWith(label.toLowerCase()) || !boundary(label.length)) continue;
        matched = agents.find((a) => a.name === label || a.id === label);
        if (matched) {
          name = token.slice(0, label.length);
          break;
        }
      }
    }
    if (name === undefined) continue;
    const end = nameStart + name.length;
    if (first === undefined) {
      first = name;
      singleClean = `${text.slice(0, at)} ${text.slice(end).trimStart()}`.trim();
    }
    if (all) for (const agent of agents) targets.add(agent);
    else if (matched) {
      firstExplicit ??= matched;
      targets.add(matched);
    }
    clean += text.slice(offset, at);
    offset = end;
    opener.lastIndex = end;
  }
  clean = (clean + text.slice(offset)).trim();
  return {
    targets: [...targets],
    firstExplicit,
    first,
    singleClean,
    clean,
    slash: clean.startsWith("/"),
  };
}
