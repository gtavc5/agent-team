import { TranscriptReader } from "./transcript";
import type { DeliveredSystem } from "../primitives/delivery";
import { createHash } from "node:crypto";
import {
  contentText,
  getCurrentSystemMessage,
  getSystemMessageText,
  renderSystemMessageUpdate,
  type Message,
} from "@earendil-works/pi-ai";

function hash(text: string) {
  return createHash("sha256").update(text).digest("base64url");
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
          const reminder = ["agent_team_panel", "provider_panel", "subagent_delegation"]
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
  private readonly reader = new TranscriptReader(8 * 1024 * 1024);
  private watermark = "";
  read(home: string, id: string) {
    try {
      this.reader.read(
        home,
        id,
        (line, identity, end) => {
          if (!line.includes("CHECKPOINT")) return;
          try {
            const row: unknown = JSON.parse(line.toString());
            if (row && typeof row === "object" && "type" in row && row.type === "CHECKPOINT")
              this.watermark = hash(identity + ":" + end + ":" + line.toString());
          } catch {
            /* Ignore malformed native records. */
          }
        },
        () => {
          this.watermark = "";
        },
      );
      return this.watermark;
    } catch {
      return "";
    }
  }
}
