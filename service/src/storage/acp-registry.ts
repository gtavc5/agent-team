import * as path from "node:path";
import { lockSync } from "proper-lockfile";
import { writeAtomicText } from "./atomic-write";
import { ensurePrivateDir, privateDirectoryExists, type yaatLayout } from "./layout";
import { rmSync } from "node:fs";
import { InvalidRegularFile, readBounded } from "./regular";

/** Serialize the entire read/modify/rename transaction across Pi processes. */
function withStoreLock<T>(file: string, update: () => T): T {
  ensurePrivateDir(path.dirname(file));
  const deadline = Date.now() + 5_000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let release: () => void;
  for (;;) {
    try {
      // The data file may not exist yet (or may have been cleared).
      // Critical sections are synchronous and short; stale locks from a
      // killed process are recoverable without deleting a live writer's lock.
      release = lockSync(file, { realpath: false, stale: 30_000 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= deadline)
        throw error;
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
  try {
    return update();
  } finally {
    release();
  }
}

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function readAcpBindings(path: string, rootDir?: string) {
  const snapshot = readRegistry(path, rootDir);
  if (snapshot.status !== "ok") return snapshot;
  const registry = snapshot.rows;
  const bindings = new Map<string, string>();
  const acpOwners = new Map<string, string>();
  const inherited = new Map<string, number>();
  // An empty value marks a conflict, including if a later row repeats one owner.
  const bind = (map: Map<string, string>, key: string, value: string) => {
    const previous = map.get(key);
    map.set(key, previous === undefined || previous === value ? value : "");
  };
  for (const entry of registry) {
    if (!entry || typeof entry !== "object") continue;
    const { piSessionId, acpSessionId } = entry as Record<string, unknown>;
    if (typeof piSessionId !== "string" || !UUID.test(piSessionId)) continue;
    if (typeof acpSessionId !== "string" || !UUID.test(acpSessionId)) continue;
    if ("inheritedThrough" in entry) {
      const tail: unknown = (entry as Record<string, unknown>).inheritedThrough;
      if (typeof tail !== "number" || !Number.isSafeInteger(tail) || tail < 0)
        return { status: "invalid-registry" } as const;
      inherited.set(acpSessionId, tail);
    }
    bind(bindings, piSessionId, acpSessionId);
    bind(acpOwners, acpSessionId.toLowerCase(), piSessionId);
  }

  for (const [pi, acp] of bindings)
    if (!acp || acpOwners.get(acp.toLowerCase()) !== pi) bindings.delete(pi);
  return { status: "ok", bindings, inherited } as const;
}

function readRegistry(path: string, rootDir?: string) {
  let registry: unknown;
  try {
    registry = JSON.parse(
      readBounded(path, 2 * 1024 * 1024, "Oversized registry", rootDir)
        .bytes.toString()
        .replace(/^\uFEFF/, ""),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (
      error instanceof SyntaxError ||
      error instanceof InvalidRegularFile ||
      code === "ELOOP" ||
      code === "ENOTDIR" ||
      code === "EISDIR"
    )
      return { status: "invalid-registry" } as const;
    return {
      status: code === "ENOENT" ? "missing" : "unavailable",
    } as const;
  }
  if (!Array.isArray(registry)) return { status: "invalid-registry" } as const;

  return { status: "ok", rows: registry as unknown[] } as const;
}

export function acpSegmentChain(
  previous: Iterable<string>,
  active?: string,
  frozen?: readonly string[],
) {
  // Align the frozen list at shared IDs so an older unlinked segment does not
  // move past a known Pi boundary. The live registry binding is the final anchor.
  const anchors = new Set([...previous].filter((id) => UUID.test(id)));
  if (active) {
    anchors.delete(active);
    anchors.add(active);
  }
  const before = new Map<string, string[]>();
  let pending: string[] = [];
  for (const id of new Set(frozen)) {
    if (!UUID.test(id)) continue;
    if (anchors.has(id)) {
      before.set(id, pending);
      pending = [];
    } else {
      pending.push(id);
    }
  }
  if (active && pending.length) {
    before.set(active, [...(before.get(active) ?? []), ...pending]);
    pending = [];
  }
  return [...[...anchors].flatMap((id) => [...(before.get(id) ?? []), id]), ...pending];
}
type RegistryRow = Record<string, unknown> & { acpSessionId: string };

const isUuid = (v: unknown): v is string =>
  typeof v === "string" && v.length === 36 && UUID.test(v);

export function unbindDecision(
  rows: readonly RegistryRow[],
  sessionLower: string,
  cutoff: number,
  protectedPi: (id: string) => boolean,
): "none" | "unbind" | "veto" {
  const matching = rows.filter((r) => r.acpSessionId.toLowerCase() === sessionLower);
  if (!matching.length) return "none";
  let boundPi: string | undefined;
  for (const row of matching) {
    if (
      typeof row.lastActive !== "number" ||
      !Number.isFinite(row.lastActive) ||
      row.lastActive >= cutoff
    )
      return "veto";
    if (!isUuid(row.piSessionId)) return "veto";
    const piLower = row.piSessionId.toLowerCase();
    if ((boundPi && boundPi !== piLower) || protectedPi(row.piSessionId)) return "veto";
    boundPi = piLower;
  }
  return "unbind";
}

type RegistryLayout = Pick<
  ReturnType<typeof yaatLayout>,
  "root" | "acpSessionRegistry" | "acpProfileDir"
>;

export function pruningSnapshot(layout: RegistryLayout) {
  const result = readRegistry(layout.acpSessionRegistry, layout.root);
  if (result.status === "missing") return [] as RegistryRow[];
  if (
    result.status !== "ok" ||
    !result.rows.every(
      (row): row is RegistryRow =>
        !!row &&
        typeof row === "object" &&
        !Array.isArray(row) &&
        "acpSessionId" in row &&
        isUuid(row.acpSessionId),
    )
  )
    return;
  return result.rows;
}

export function unbindIfStale(
  layout: RegistryLayout,
  sessionLower: string,
  cutoff: number,
  revalidate: () => ((id: string) => boolean) | undefined,
) {
  return withStoreLock(layout.acpSessionRegistry, () => {
    if (!privateDirectoryExists(layout.acpProfileDir, layout.root)) return false;
    const fresh = pruningSnapshot(layout);
    if (!fresh) return false;
    const protectedPi = revalidate();
    if (!protectedPi) return false;
    const decision = unbindDecision(fresh, sessionLower, cutoff, protectedPi);
    if (decision === "veto") return false;
    if (decision === "unbind")
      writeAtomicText(
        layout.acpSessionRegistry,
        JSON.stringify(fresh.filter((r) => r.acpSessionId.toLowerCase() !== sessionLower)) + "\n",
        () => {
          if (!privateDirectoryExists(layout.acpProfileDir, layout.root))
            throw Error("ACP profile directory changed");
        },
      );
    return true;
  });
}

export function acpRecords(file: string): readonly unknown[] {
  const snapshot = readRegistry(file);
  if (snapshot.status === "ok") return snapshot.rows;
  if (snapshot.status === "missing") return [];
  throw Error("Cannot read ACP session registry");
}
export function updateAcpRecords(
  file: string,
  serialize: (rows: readonly unknown[]) => string | undefined,
) {
  withStoreLock(file, () => {
    const next = serialize(acpRecords(file));
    if (next === undefined) rmSync(file, { force: true });
    else writeAtomicText(file, next);
  });
}
