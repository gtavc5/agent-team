import * as fs from "node:fs";
import { readJson, writeAtomicText } from "../../storage/atomic-write";
import { acpProfileLayout } from "../../storage/layout";
import { resolvePiAgentDir } from "../config";
import { withStoreLock } from "./store-lock";
import { stepKey, type ForkAnchor } from "./fork";
import type { DeliveredSystem } from "../stream/instructions";

export type Trust = "exact" | "interrupted-anchorable" | "divergent";
export interface ConversationCursor {
  count: number;
  digest: string;
}

export interface SavedSessionRecord {
  piSessionId: string;
  acpSessionId: string;
  acpModelId: string;
  credentialId: string;
  cwd: string;
  cursorVersion?: 2;
  cursor?: ConversationCursor;
  delivered?: DeliveredSystem;
  trust?: Trust;
  expectedAssistant?: string;
  anchors?: ForkAnchor[];
  inheritedThrough?: number;
  lastActive: number;
}

export function resolveSessionStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return acpProfileLayout(resolvePiAgentDir(env)).acpSessionRegistry;
}

const MAX_RECORDS = 256;
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

export class AcpSessionStore {
  constructor(private readonly file = resolveSessionStorePath()) {}

  get(piSessionId: string): SavedSessionRecord | undefined {
    return this.read()
      .filter((record) => Date.now() - record.lastActive <= MAX_AGE_MS)
      .find((record) => record.piSessionId === piSessionId);
  }

  forkParent(piSessionId: string) {
    const records = this.read();
    const matches = records.filter((r) => r.piSessionId === piSessionId);
    const parent = matches[0];
    if (
      matches.length !== 1 ||
      !parent ||
      !hasCursor(parent) ||
      Date.now() - parent.lastActive > MAX_AGE_MS ||
      records.some((r) => r !== parent && r.acpSessionId === parent.acpSessionId)
    )
      return;
    return parent;
  }

  getAcpSessionId(piSessionId: string): string | undefined {
    return this.get(piSessionId)?.acpSessionId;
  }

  save(record: SavedSessionRecord): void {
    withStoreLock(this.file, () => {
      const records = this.read().filter(
        (candidate) => candidate.piSessionId !== record.piSessionId,
      );
      records.push(record);
      records.sort((left, right) => right.lastActive - left.lastActive);
      this.write(records.slice(0, MAX_RECORDS));
    });
  }

  /** Removes the Pi session's record; with `acpSessionId`, only when the record still points at that ACP session. */
  remove(piSessionId: string, acpSessionId?: string): void {
    withStoreLock(this.file, () =>
      this.write(
        this.read().filter(
          (record) =>
            record.piSessionId !== piSessionId ||
            (acpSessionId !== undefined && record.acpSessionId !== acpSessionId),
        ),
      ),
    );
  }

  private read(): SavedSessionRecord[] {
    try {
      const parsed = readJson<unknown>(this.file);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(validRecord);
    } catch {
      return [];
    }
  }

  private write(records: SavedSessionRecord[]): void {
    if (records.length === 0) {
      fs.rmSync(this.file, { force: true });
      return;
    }
    // Usage discovery and pruning refuse a registry above 2 MiB. Shed old
    // fork hints before sacrificing ownership or committing an unreadable file.
    const limit = 2 * 1024 * 1024;
    const rows = records.map((record) => JSON.stringify(record));
    let bytes = rows.reduce((total, row) => total + Buffer.byteLength(row) + 1, 2);
    for (let i = rows.length - 1; bytes > limit && i >= 0; i--) {
      const record = records[i];
      if (!hasCursor(record) || !record.anchors) continue;
      const shorter = JSON.stringify({ ...record, anchors: undefined });
      bytes -= Buffer.byteLength(rows[i]) - Buffer.byteLength(shorter);
      rows[i] = shorter;
    }
    if (bytes > limit) throw new Error("ACP session registry exceeds the 2 MiB reader limit");
    writeAtomicText(this.file, `[${rows.join(",")}]\n`);
  }
}

function validRecord(value: unknown): value is SavedSessionRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<SavedSessionRecord>;
  return (
    typeof record.piSessionId === "string" &&
    typeof record.acpSessionId === "string" &&
    typeof record.acpModelId === "string" &&
    typeof record.credentialId === "string" &&
    typeof record.cwd === "string" &&
    (record.inheritedThrough === undefined ||
      (Number.isSafeInteger(record.inheritedThrough) && record.inheritedThrough >= 0)) &&
    typeof record.lastActive === "number" &&
    Number.isFinite(record.lastActive)
  );
}

// Usage attribution and the account witness outlive a disposable replay cursor.
export function hasCursor(record: SavedSessionRecord): record is SavedSessionRecord & {
  cursor: ConversationCursor;
  trust: Trust;
  delivered: DeliveredSystem;
} {
  return (
    record.cursorVersion === 2 &&
    !!record.cursor &&
    Number.isSafeInteger(record.cursor.count) &&
    record.cursor.count > 0 &&
    typeof record.cursor.digest === "string" &&
    (record.trust === "exact" ||
      record.trust === "interrupted-anchorable" ||
      record.trust === "divergent") &&
    (record.expectedAssistant === undefined || typeof record.expectedAssistant === "string") &&
    !!record.delivered &&
    typeof record.delivered.base === "string" &&
    typeof record.delivered.watermark === "string" &&
    !!record.delivered.sections &&
    typeof record.delivered.sections === "object" &&
    !Array.isArray(record.delivered.sections) &&
    Object.values(record.delivered.sections).every((v) => typeof v === "string") &&
    (record.anchors === undefined ||
      (Array.isArray(record.anchors) &&
        record.anchors.every(
          (a) =>
            a &&
            typeof a.entryId === "string" &&
            typeof a.messageId === "string" &&
            stepKey.test(a.messageId) &&
            typeof a.prefix === "string" &&
            typeof a.assistant === "string",
        )))
  );
}
