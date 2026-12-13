import * as fs from "node:fs";
import { readAcpBindings } from "../storage/acp-registry";
import { yaatLayout } from "../storage/layout";
import { readRegular } from "../storage/regular";

const ACP_SESSION_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const ACP_HISTORY_SCAN_BYTES = 1024 * 1024;

export interface SessionFileEvidence {
  materialized: boolean;
  previousAcpSessionIds: string[];
  acpSessionIds: string[];
}

export function inspectSessionFileEvidence(
  sessionFile: string | null,
  acp?: { sessionId?: string | null; dataDir?: string },
): SessionFileEvidence {
  let materialized = false;
  const previousAcpSessionIds: string[] = [];
  if (sessionFile) {
    try {
      const stat = fs.lstatSync(sessionFile);
      materialized = stat.isFile() && stat.size > 0;
    } catch {
      materialized = false;
    }
  }
  if (materialized && sessionFile) {
    try {
      readRegular(sessionFile, (fd, size) => {
        // Compaction bindings are near the tail. Bound the synchronous clear-time
        // probe instead of reading an arbitrarily large native transcript.
        const length = Math.min(size, ACP_HISTORY_SCAN_BYTES);
        const bytes = Buffer.alloc(length);
        let read = 0;
        while (read < length) {
          const count = fs.readSync(fd, bytes, read, length - read, size - length + read);
          if (count === 0) break;
          read += count;
        }
        let text = bytes.toString("utf8", 0, read);
        if (size > length) {
          const firstNewline = text.indexOf("\n");
          text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
        }
        for (const line of text.split("\n")) {
          try {
            const row = JSON.parse(line) as {
              type?: unknown;
              details?: { previousAcpSessionId?: unknown };
            } | null;
            const previous = row?.details?.previousAcpSessionId;
            if (row?.type === "compaction" && typeof previous === "string")
              previousAcpSessionIds.push(previous);
          } catch {
            // Ignore a partial trailing line or unrelated malformed history.
          }
        }
      });
    } catch {
      // A non-empty file still proves materialization if its tail is unreadable.
    }
    previousAcpSessionIds.reverse();
  }
  const acpIds: string[] = [...previousAcpSessionIds];
  if (acp?.sessionId && acp.dataDir) {
    try {
      const layout = yaatLayout(acp.dataDir);
      const registry = readAcpBindings(layout.acpSessionRegistry, layout.root);
      const current = registry.status === "ok" ? registry.bindings.get(acp.sessionId) : undefined;
      if (current) acpIds.push(current);
    } catch {
      // Clearing stays available when the external ACP registry is unreadable.
    }
  }
  const acpSessionIds = [...new Set(acpIds.filter((id) => ACP_SESSION_ID.test(id)))];
  return { materialized, previousAcpSessionIds, acpSessionIds };
}
