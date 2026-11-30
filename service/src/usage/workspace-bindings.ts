import { readSync } from "node:fs";
import { readRegular } from "../storage/regular";
import type { DatabaseSync } from "node:sqlite";
import type { UsageObservation } from "../../../shared/usage";
import { readWorkspaceMetadata } from "../workspace/state";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Fresh pi-subagents runs have parentSession too. Only the managed run path
// may opt in; copied branches live under forks/, not run-N/session.jsonl.
export function piSessionHeaderId(
  header: Record<string, unknown> | null | undefined,
  subagent: boolean,
): string | undefined {
  if (
    header?.type === "session" &&
    header.version === 3 &&
    typeof header.id === "string" &&
    (subagent ? UUID.test(header.id) : !header.parentSession)
  )
    return header.id;
}

/** A managed path names the candidate owner; the native header must agree with its ID. */
export function verifiesPiSession(file: string, sessionId: string): boolean {
  return readPiSessionId(file, false) === sessionId;
}

export function readPiSessionId(file: string, subagent: boolean): string | undefined {
  try {
    return readRegular(file, (fd) => {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, Math.min(4096, buffer.length - length), length);
        if (!count) return;
        const end = buffer.subarray(length, length + count).indexOf(10);
        if (end !== -1) {
          const header = JSON.parse(buffer.toString("utf8", 0, length + end)) as Record<
            string,
            unknown
          > | null;
          return piSessionHeaderId(header, subagent);
        }
        length += count;
      }
    });
  } catch {
    // Absent, torn, or unreadable headers are not ownership evidence.
  }
}

export function recordWorkspaceBinding(
  db: DatabaseSync,
  source: UsageObservation["source"],
  sessionId: string,
  workspaceId: string,
): void {
  db.prepare("INSERT OR IGNORE INTO usage_workspace(source,session,workspace) VALUES(?,?,?)").run(
    source,
    sessionId,
    workspaceId,
  );
}

export function storedCodexWorkspaceBindings(baseDir: string): Map<string, string | null> {
  const bindings = new Map<string, string | null>();
  for (const workspace of readWorkspaceMetadata(baseDir)) {
    for (const agent of workspace.agents) {
      const session = agent?.session;
      if (
        session?.config?.backend !== "codex" ||
        typeof session.sessionId !== "string" ||
        !UUID.test(session.sessionId)
      )
        continue;
      if (session.config.workspaceId != null && session.config.workspaceId !== workspace.id)
        continue;
      const previous = bindings.get(session.sessionId);
      bindings.set(
        session.sessionId,
        previous === undefined || previous === workspace.id ? workspace.id : null,
      );
    }
  }
  return bindings;
}
