import * as fs from "fs";
import * as path from "path";
import { formatReportMarker, type MessageStatus, type PromptEnvelope } from "../session/types";
import type { Assignment, Message, WorkScope, WorkReferences } from "../workspace/types";
import { writeAtomicJson } from "../storage/atomic-write";
import type { Task } from "./objectives";
import type { ReportKind } from "../../../shared/workspace-types";

export type { ReportKind };
export type ReportBoardState = "not_applicable" | "pending" | "applied";
export type ReportLeadDeliveryState =
  "pending" | "enqueued" | "dispatching" | "sent_to_pi" | "outcome_unknown" | "error" | "settled";

export interface FrozenContextWrite {
  objectiveInstanceId?: string;
  objectiveId: string;
  expectedPrevUpdatedAt: number | null;
  context: string;
  stamp?: { at: number; commit?: string };
}

export interface FrozenTaskTransition {
  objectiveId: string;
  taskId: string;
  expectedSession: string;
  assignmentId: string;
  reportId: string;
}

export interface FrozenReportPlan {
  answeredInputIds: string[];
  finishedInputIds?: string[];
  partial?: boolean;
  contextWrite: FrozenContextWrite | null;
  taskTransitions: FrozenTaskTransition[];
}

export interface ReportLeadDelivery {
  state: ReportLeadDeliveryState;
  acceptedByPiAt?: number;
  settledAt?: number;
  errorMessage?: string;
}

export interface ReportJournalEntry {
  reportId: string;
  callId: string;
  seq: number;
  kind: ReportKind;
  workerWsId: string;
  workerName: string;
  leadMessageId: string;
  userInputIds?: string[];
  payload: { text?: string; context?: string; objectiveId?: string; userContext?: string };
  // Survives compaction so partial deliveries and verdicts still resolve.
  assignment?: Assignment;
  source?: { projectId: string; leadWsId: string; digest: string; batchMessageId?: string };
  boardWarning?: string;
  frozenPlan: FrozenReportPlan | null;
  boardState: ReportBoardState;
  leadDelivery: ReportLeadDelivery;
  createdAt: number;
}

export type NewReportJournalEntry = Omit<
  ReportJournalEntry,
  "seq" | "leadMessageId" | "payload"
> & {
  payload: ReportJournalEntry["payload"] & { text: string };
};

export interface WorkAction extends WorkScope, WorkReferences {
  seq?: number;
  action: "start" | "message" | "accept" | "rework";
  callId: string;
  workerWsId: string;
  leadWsId: string;
  inputId?: string;
  reportId?: string;
  expectedUpdatedAt?: number;
  // Retain previous task rows only until the worker input settles.
  before?: Task[];
  state: "pending" | "waiting" | "applied" | "skipped";
}

interface JournalSnapshot {
  actions?: WorkAction[];
  version: 1;
  nextSeq: number;
  entries: ReportJournalEntry[];
}

export interface ReportJournalStoreOptions {
  beforeRename?: () => void;
  onWorkChanged?: () => void;
}

export function reportLeadMessageId(reportId: string): string {
  return `report-${reportId}`;
}

export function reportPromptInputId(reportId: string): string {
  return `report:${reportId}`;
}

export function buildReportEnvelope(
  entry: ReportJournalEntry,
  formattedBody: string,
): PromptEnvelope {
  const marker = formatReportMarker(entry.reportId);
  return {
    inputId: reportPromptInputId(entry.reportId),
    text: formattedBody.includes(marker)
      ? formattedBody
      : `${marker}${formattedBody ? `\n${formattedBody}` : ""}`,
    reportId: entry.reportId,
  };
}

const DELIVERY_RANK = new Map<ReportLeadDeliveryState, number>([
  ["pending", 0],
  ["enqueued", 1],
  ["dispatching", 2],
  ["sent_to_pi", 3],
  ["outcome_unknown", 3],
  ["error", 3],
  ["settled", 4],
]);

const MESSAGE_DELIVERY = new Map<MessageStatus, ReportLeadDeliveryState>([
  ["queued", "enqueued"],
  ["starting", "enqueued"],
  ["dispatching", "dispatching"],
  ["streaming", "dispatching"],
  ["done", "sent_to_pi"],
  ["outcome_unknown", "outcome_unknown"],
  ["error", "error"],
]);

type DeliveryRow = Pick<
  Message,
  "status" | "dispatchAttempt" | "queuedFor" | "steering" | "queuedEnvelope"
>;

interface DeliveryDecision {
  state: ReportLeadDeliveryState;
  action: "enqueue" | "probe" | "none" | { finish: "done" | "error" | "outcome_unknown" };
  batchable: boolean;
}

export function decideReportDelivery(
  current: ReportLeadDeliveryState,
  row?: DeliveryRow,
  receipt?: ReportLeadDeliveryState,
): DeliveryDecision {
  const observed = receipt ?? (row && MESSAGE_DELIVERY.get(row.status));
  // Rejection clears the claim and flushes the queued row before the journal mirror.
  // A lower-ranked receipt alone is not evidence that the prior write was rejected.
  const unwritten = row?.status === "queued" && !row.dispatchAttempt && !row.steering;
  let state = current;
  if (observed && DELIVERY_RANK.get(observed)! > DELIVERY_RANK.get(current)!) {
    if (observed !== "settled" || current === "sent_to_pi") state = observed;
  } else if (current === "dispatching" && observed === "enqueued" && unwritten) {
    state = "enqueued";
  }
  const absentPending = state === "pending" && !row;
  const queued = state === "enqueued" && unwritten;
  const inbox = !!row?.queuedEnvelope?.reportId && row.queuedEnvelope.panelContext === undefined;
  let action: DeliveryDecision["action"] = "none";
  if (state === "dispatching" && row?.status === "dispatching") action = "probe";
  else if (absentPending || (queued && !row.queuedFor)) action = "enqueue";
  else if (row?.status === "queued" && inbox) {
    // An assigned row will drain even without a new enqueue. Retire a stale copy
    // before releasing the queue, or a terminal journal receipt offers no protection.
    if (state === "outcome_unknown" || state === "error") action = { finish: state };
    else if (state === "sent_to_pi" || state === "settled") action = { finish: "done" };
  }
  return { state, action, batchable: absentPending || (queued && inbox) };
}

function compactEntry(entry: ReportJournalEntry): ReportJournalEntry {
  const deliveredBatch = entry.source?.batchMessageId && entry.leadDelivery.state === "sent_to_pi";
  if (entry.boardState === "pending" || (!deliveredBatch && entry.leadDelivery.state !== "settled"))
    return entry;
  if (entry.frozenPlan === null && !Object.keys(entry.payload).length) return entry;
  // The bridge forwards Pi's toolCallId and Codex sends the app-server callId.
  // Neither gives the hub a retry expiry or durable acknowledgement of the
  // tool result. Keep every settled call's deduplication tombstone for the
  // project's lifetime, not just the latest calls or a wall-clock window.
  return { ...entry, payload: {}, frozenPlan: null };
}

export class ReportJournalStore {
  revision = 0;
  private file: string | null = null;
  private entries: ReportJournalEntry[] = [];
  private nextSeq = 1;
  private legacy = false;
  private actions: WorkAction[] = [];

  constructor(private readonly options: ReportJournalStoreOptions = {}) {}

  load(projectDir: string): ReportJournalEntry[] {
    const file = path.join(projectDir, "inbox.json");
    let entries: ReportJournalEntry[] = [];
    let nextSeq = 1;
    let actions: WorkAction[] = [];
    let legacy = false;
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as
        Partial<JournalSnapshot> | ReportJournalEntry[] | null;
      if (Array.isArray(parsed)) {
        entries = parsed;
        legacy = true;
      } else if (
        parsed?.version === 1 &&
        Array.isArray(parsed.entries) &&
        Number.isSafeInteger(parsed.nextSeq) &&
        parsed.nextSeq! > 0
      ) {
        entries = parsed.entries;
        nextSeq = parsed.nextSeq!;
        actions = parsed.actions ?? [];
      } else {
        throw new Error(
          `Invalid report journal "${file}": expected an array or version 1 snapshot`,
        );
      }
      for (const entry of entries) {
        if (
          !Number.isSafeInteger(entry.seq) ||
          entry.seq < 1 ||
          entry.seq >= Number.MAX_SAFE_INTEGER
        )
          throw new Error(`Invalid report sequence in "${file}"`);
        nextSeq = Math.max(nextSeq, entry.seq + 1);
      }
    }
    this.actions = actions;
    this.revision = entries.length || actions.length ? 1 : 0;
    this.file = file;
    this.entries = entries;
    this.nextSeq = nextSeq;
    this.legacy = legacy;
    return this.list();
  }

  workActions(): readonly WorkAction[] {
    return this.actions;
  }

  saveAction(action: WorkAction): void {
    const actions = [...this.actions];
    const i = actions.findIndex((a) => a.callId === action.callId);
    // Reports and verdicts share one durable order even on a coarse clock.
    if (i < 0) actions.push({ ...action, seq: this.nextSeq });
    else actions[i] = { ...action, seq: actions[i].seq };
    this.persist(this.entries, this.nextSeq + (i < 0 ? 1 : 0), actions);
  }

  list(): ReportJournalEntry[] {
    return [...this.entries];
  }

  getByReportId(reportId: string): ReportJournalEntry | undefined {
    return this.entries.find((entry) => entry.reportId === reportId);
  }

  findByCallId(callId: string): ReportJournalEntry | undefined {
    return this.entries.find((entry) => entry.callId === callId);
  }

  append(input: NewReportJournalEntry): { entry: ReportJournalEntry; duplicate: boolean } {
    const duplicate = this.findByCallId(input.callId);
    if (duplicate) return { entry: duplicate, duplicate: true };

    const seq = this.nextSeq;
    if (seq >= Number.MAX_SAFE_INTEGER) throw new Error("Report sequence exhausted");
    const entry: ReportJournalEntry = {
      ...input,
      seq,
      leadMessageId: reportLeadMessageId(input.reportId),
    };
    this.persist([...this.entries, entry], seq + 1);
    return { entry: this.entries.at(-1)!, duplicate: false };
  }

  updateBoardState(
    reportId: string,
    boardState: ReportBoardState,
    boardWarning?: string,
  ): ReportJournalEntry {
    return this.update(reportId, (entry) => ({ ...entry, boardState, boardWarning }));
  }

  // Bind only after the recovery row is durable. A later Codex delta may
  // omit retained reports, so keep the original message for those IDs.
  bindBatch(message: Message): void {
    const ids = new Set(message.reportBatch?.parts.map((part) => part.reportId));
    const entries = this.entries.map((e) =>
      e.source && ids.has(e.reportId)
        ? { ...e, source: { ...e.source, batchMessageId: message.id } }
        : e,
    );
    if (entries.some((entry, i) => entry !== this.entries[i])) this.persist(entries);
  }

  updateLeadDelivery(reportId: string, receipt: ReportLeadDelivery, row?: DeliveryRow): void {
    const entry = this.getByReportId(reportId);
    if (!entry) return;
    this.reconcileDelivery(entry, row, receipt);
  }

  planDeliveries<Row extends DeliveryRow>(findRow: (id: string) => Row | undefined) {
    return this.entries.map((report) => {
      const row = findRow(report.leadMessageId);
      return { report, row, ...this.reconcileDelivery(report, row) };
    });
  }

  private reconcileDelivery(
    entry: ReportJournalEntry,
    row?: DeliveryRow,
    receipt?: ReportLeadDelivery,
  ): DeliveryDecision {
    const decision = decideReportDelivery(entry.leadDelivery.state, row, receipt?.state);
    if (decision.state !== entry.leadDelivery.state) {
      this.update(entry.reportId, (e) => ({
        ...e,
        leadDelivery: { ...e.leadDelivery, ...receipt, state: decision.state },
      }));
    }
    return decision;
  }

  private update(
    reportId: string,
    change: (entry: ReportJournalEntry) => ReportJournalEntry,
  ): ReportJournalEntry {
    const index = this.entries.findIndex((entry) => entry.reportId === reportId);
    if (index < 0) throw new Error(`Report "${reportId}" is not in the journal`);
    const updated = change(this.entries[index]);
    const entries = [...this.entries];
    entries[index] = updated;
    this.persist(entries);
    return this.entries[index];
  }

  compact(): void {
    const entries = this.entries.map(compactEntry);
    if (this.legacy || entries.some((entry, index) => entry !== this.entries[index]))
      this.persist(entries);
  }

  private persist(
    entries: ReportJournalEntry[],
    nextSeq = this.nextSeq,
    actions = this.actions,
  ): void {
    if (!this.file) throw new Error("Report journal is not loaded; call load(projectDir) first");
    const snapshot: JournalSnapshot = {
      version: 1,
      nextSeq,
      actions,
      entries: entries.map(compactEntry),
    };
    writeAtomicJson(this.file, snapshot, this.options.beforeRename);
    this.actions = actions;
    this.entries = snapshot.entries;
    const revision = ++this.revision;
    if (this.options.onWorkChanged)
      queueMicrotask(() => {
        if (this.revision === revision) this.options.onWorkChanged?.();
      });
    this.nextSeq = nextSeq;
    this.legacy = false;
  }
}
