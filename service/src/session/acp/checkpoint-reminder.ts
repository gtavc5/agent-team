import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fstatSync, readSync } from "node:fs";
import { acpProfileLayout } from "../../storage/layout";
import { readBounded, readRegular } from "../../storage/regular";
import {
  PI_PANEL_CONTEXT_TYPE,
  supersededPiRecoveryTurns,
  type PiContextMessage,
} from "../pi-recovery";
import { count, optional, parseJson, row } from "../pi-values";

export type AcpReminder = { acpSessionId: string; checkpoints: number; text: string };
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const registryLimit = 2 * 1024 * 1024;
const lineLimit = 8 * 1024 * 1024;
const sectionNames = ["agent_team_panel", "provider_panel"] as const;

function reminderText(sections: (string | undefined)[]) {
  const instructions = sections.filter((text) => text?.trim()).join("\n\n");
  return instructions && `# YAAT session instructions (reminder)\n\n${instructions}\n\n---\n\n`;
}

export function readAcpSessionId(piAgentDir: string | undefined, piSessionId: string) {
  if (!piAgentDir) return;
  return optional(() => {
    const { bytes } = readBounded(
      acpProfileLayout(piAgentDir).acpSessionRegistry,
      registryLimit,
      "Oversized ACP registry",
    );
    const records = parseJson(bytes.toString());
    if (!Array.isArray(records)) return;
    const { acpSessionId } = row(records.find((record) => row(record).piSessionId === piSessionId));
    if (typeof acpSessionId === "string" && uuid.test(acpSessionId)) return acpSessionId;
  });
}

type Cursor = { file: string; identity: string; offset: number; checkpoints: number };
type StoredMessage = PiContextMessage & {
  customType?: string;
  details?: unknown;
  yaatAcpReminder?: unknown;
};

function scan(file: string, cursor: Cursor | undefined): Cursor {
  return readRegular(file, (fd, size) => {
    const { dev, ino } = fstatSync(fd, { bigint: true });
    const identity = `${dev}:${ino}`;
    let { offset, checkpoints } =
      cursor?.file === file && cursor.identity === identity && cursor.offset <= size
        ? cursor
        : { offset: 0, checkpoints: 0 };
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
          if (line.includes("CHECKPOINT") && row(parseJson(line.toString())).type === "CHECKPOINT")
            checkpoints++;
        }
        complete = offset + lf + 1;
        length = 0;
        chunks = [];
        pos = lf + 1;
      }
      offset += n;
    }
    // A writer can be between writes. Re-read any incomplete final line next turn.
    return { file, identity, offset: complete, checkpoints };
  });
}

export function acpCheckpointDetector(piAgentDir: string | undefined) {
  const paths = piAgentDir ? acpProfileLayout(piAgentDir) : undefined;
  let cursor: Cursor | undefined;
  return (
    session: ExtensionContext["sessionManager"],
    sections: Record<string, string>,
    next?: PiContextMessage,
  ): AcpReminder | undefined => {
    const text = reminderText(sectionNames.map((name) => sections[name]));
    if (!paths || !text) return;
    const acpSessionId = readAcpSessionId(piAgentDir, session.getSessionId());
    if (!acpSessionId) return;
    return optional(() => {
      cursor = scan(paths.acpTranscriptFile(acpSessionId), cursor);
      const { checkpoints } = cursor;
      if (!checkpoints) return;
      // Include entries before Pi-side compaction, but not failed recovery turns
      // that this or an earlier recovery request removes from the ACP context.
      const messages = session.getBranch().flatMap((entry): StoredMessage[] => {
        if (entry.type === "message" && entry.message.role !== "system") return [entry.message];
        if (entry.type === "custom_message")
          return [{ role: "custom", details: entry.details, customType: entry.customType }];
        if (entry.type === "branch_summary") return [{ role: "branchSummary" }];
        return [];
      });
      if (next) messages.push(next);
      const omitted = supersededPiRecoveryTurns(messages);
      const handled = messages.some((message, index) => {
        if (omitted.has(index)) return false;
        const reminder = row(
          message.role === "user"
            ? message.yaatAcpReminder
            : message.role === "custom" && message.customType === PI_PANEL_CONTEXT_TYPE
              ? row(message.details).yaatAcpReminder
              : undefined,
        );
        return (
          reminder.acpSessionId === acpSessionId &&
          (count(reminder.checkpoints) ?? 0) >= checkpoints
        );
      });
      if (!handled) return { acpSessionId, checkpoints, text };
    });
  };
}

function currentReminderText(messages: AgentMessage[]) {
  return reminderText(
    sectionNames.map((name) => {
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        const section = message.role === "system" ? message.sections?.[name] : undefined;
        if (section === undefined) continue;
        // Pi wraps each structured section and uses null to remove it.
        const start = `<${name}>\n`,
          end = `\n</${name}>`;
        return section?.startsWith(start) && section.endsWith(end)
          ? section.slice(start.length, -end.length)
          : undefined;
      }
    }),
  );
}

export function projectAcpReminders(
  messages: AgentMessage[],
  readSessionId?: () => string | undefined,
) {
  // Pi has applied the system prompt patch, but ACP has not yet rebuilt its session.
  const text = readSessionId && currentReminderText(messages);
  let activeId: string | undefined;
  for (const message of messages) {
    let metadata: unknown;
    if (message.role === "user") {
      const user = message as typeof message & { yaatAcpReminder?: AcpReminder };
      metadata = user.yaatAcpReminder;
      delete user.yaatAcpReminder;
    } else if (message.role === "custom" && message.customType === PI_PANEL_CONTEXT_TYPE) {
      const details = row(message.details);
      if (!("yaatAcpReminder" in details)) continue;
      const { yaatAcpReminder, ...rest } = details;
      metadata = yaatAcpReminder;
      message.details = rest;
    } else continue;
    const reminder = row(metadata);
    if (!readSessionId || !text || reminder.text !== text) continue;
    activeId ??= readSessionId() ?? "";
    if (!activeId || reminder.acpSessionId !== activeId) continue;
    // Keep matching prefixes byte-stable for retries, tools and ACP's warm history fingerprint.
    message.content =
      typeof message.content === "string"
        ? text + message.content
        : [{ type: "text", text }, ...message.content];
  }
}
