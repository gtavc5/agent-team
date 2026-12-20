import { createHash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";
import {
  contentText,
  getCurrentSystemMessage,
  getSystemMessageText,
  renderSystemMessageUpdate,
  type Message,
} from "@earendil-works/pi-ai";
import { acpTranscriptRelativeParts } from "../../storage/layout";
import { readRegularFromPinnedDir, withPinnedDirUnderRoot } from "../../storage/regular";

const lineLimit = 8 * 1024 * 1024;
type Cursor = { identity: string; offset: number; watermark: string };

function hash(text: string) {
  return createHash("sha256").update(text).digest("base64url");
}

export interface DeliveredSystem {
  base: string;
  sections: Record<string, string>;
  watermark: string;
}

export function instructionsFor(messages: Message[]) {
  const system = getCurrentSystemMessage(messages);
  const sections = Object.fromEntries(
    Object.entries(system?.sections ?? {}).filter(
      (entry): entry is [string, string] => entry[1] !== null,
    ),
  );
  // Pi projects a forced override as a plain head, including the empty override.
  const structured = messages.some((m) => m.role === "system" && m.sections !== undefined);
  const base = hash(JSON.stringify([structured, system ? contentText(system.content) : ""]));
  const digests = Object.fromEntries(
    Object.entries(sections).map(([name, text]) => [name, hash(text)]),
  );
  return {
    base,
    prompt: system ? getSystemMessageText(system) : "",
    tools: system?.toolsAdded ?? [],
    prepare(previous: DeliveredSystem | undefined, watermark: string) {
      const patch = Object.create(null) as Record<string, string | null>;
      const parts: string[] = [];
      if (previous) {
        for (const [name, text] of Object.entries(sections)) {
          if (previous.sections[name] !== digests[name]) patch[name] = text;
        }
        for (const name of Object.keys(previous.sections)) {
          if (!Object.hasOwn(sections, name)) patch[name] = null;
        }
        const update = renderSystemMessageUpdate({
          role: "system",
          content: "",
          sections: patch,
          timestamp: 0,
        });
        if (update) parts.push("# Updated Pi session instructions\n\n" + update);
        if (watermark && watermark !== previous.watermark) {
          const reminder = ["agent_team_panel", "provider_panel"]
            .filter((name) => !Object.hasOwn(patch, name))
            .map((name) => sections[name])
            .filter(Boolean)
            .join("\n\n");
          if (reminder) parts.push("# YAAT session instructions (reminder)\n\n" + reminder);
        }
      }
      return {
        text: parts.join("\n\n"),
        // A cancelled prompt can remain in agy. Reassert every attempted
        // change on retry, even if Pi reverted it to the previous value.
        unconfirmed: !previous
          ? {
              base,
              sections: Object.fromEntries(Object.keys(sections).map((name) => [name, ""])),
              watermark: "",
            }
          : Object.keys(patch).length
            ? {
                ...previous,
                sections: {
                  ...previous.sections,
                  ...Object.fromEntries(Object.keys(patch).map((name) => [name, ""])),
                },
              }
            : previous,
        delivered: { base, sections: digests, watermark: watermark || previous?.watermark || "" },
      };
    },
  };
}

// A scan is speculative. Only the delivery cursor persisted by the completed prompt
// acknowledges a native checkpoint, even when the same file is read after a restart.
export class CheckpointReader {
  private cursor?: Cursor;
  read(home: string, id: string) {
    try {
      this.cursor = withPinnedDirUnderRoot(home, home, (root) =>
        readRegularFromPinnedDir(root, acpTranscriptRelativeParts(id), (fd, size) =>
          scan(fd, size, this.cursor),
        ),
      );
      return this.cursor.watermark;
    } catch {
      return "";
    }
  }
}

function scan(fd: number, size: number, cursor: Cursor | undefined): Cursor {
  const { dev, ino } = fstatSync(fd, { bigint: true });
  const identity = `${dev}:${ino}`;
  let { offset, watermark } =
    cursor?.identity === identity && cursor.offset <= size ? cursor : { offset: 0, watermark: "" };
  let complete = offset,
    length = 0;
  let chunks: Buffer[] = [];
  const buffer = Buffer.allocUnsafe(Math.min(65536, size - offset));
  while (offset < size) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!n) break;
    const bytes = buffer.subarray(0, n);
    for (let pos = 0; pos < n;) {
      const lf = bytes.indexOf(10, pos);
      const part = bytes.subarray(pos, lf < 0 ? n : lf);
      length += part.length;
      if (lf < 0) {
        if (length <= lineLimit) chunks.push(Buffer.from(part));
        break;
      }
      if (length <= lineLimit) {
        const line = chunks.length ? Buffer.concat([...chunks, part], length) : part;
        if (line.includes("CHECKPOINT")) {
          try {
            const row: unknown = JSON.parse(line.toString());
            if (row && typeof row === "object" && "type" in row && row.type === "CHECKPOINT")
              watermark = hash(identity + ":" + (offset + lf) + ":" + line.toString());
          } catch {
            /* Ignore malformed native records. */
          }
        }
      }
      complete = offset + lf + 1;
      length = 0;
      chunks = [];
      pos = lf + 1;
    }
    offset += n;
  }
  // A writer can be between writes. Re-read any incomplete final line next turn.
  return { identity, offset: complete, watermark };
}
