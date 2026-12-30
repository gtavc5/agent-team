import type { ReviewMode, ReviewVerdict, WorkReferences } from "../workspace/types";
import type { EntryKind } from "../workspace/history-index";
import type { GroupPatch, IssueFilter, IssuePatch } from "./issue-board";
import type { Note, NoteSummary } from "./notes";
import type { ObjectiveStatus, Priority, TaskState } from "./objectives";

export const WORKER_REPORT_NOTICE =
  "Worker reports arrive asynchronously as [From session …] messages after your turn ends.";

export interface WorkSelection {
  objectiveId?: string;
  taskIds?: string[];
  issueIds?: string[];
}

export interface ReviewDispatchArgs {
  reviewSessionId?: string;
  reviewMode?: ReviewMode;
  maxRounds?: number;
}

export interface ReviewEdit extends ReviewDispatchArgs {
  assignmentId: string;
  reportId?: string;
}

export interface ManageWork extends WorkSelection, WorkReferences, ReviewDispatchArgs {
  action: "message" | "accept" | "rework";
  message?: string;
  reportId?: string;
}

export interface StartSessionArgs extends WorkSelection, ReviewDispatchArgs {
  inspectReportId?: string;
  title: string;
  cwd: string;
  task: string;
  preset?: string;
  model?: string;
  effort?: string;
  taskId?: string;
  isolated?: boolean;
}

// Fields to set on an objective; given lists replace the old ones.
export interface ObjectivePatch {
  id: string;
  title?: string;
  goal?: string;
  status?: ObjectiveStatus;
  priority?: Priority;
  reason?: string;
  context?: string;
  dependsOn?: string[];
  notes?: string;
}

// A task's text and state, or a decision's question and outcome ("" reopens);
// remove deletes the item.
export interface ItemPatch {
  text?: string;
  state?: TaskState;
  outcome?: string;
  remove?: boolean;
}

// What a worker's finish_task also writes: its objective's new context,
// and an optional verdict when finishing a routed review assignment.
export interface FinishPatch extends WorkSelection {
  context?: string;
  assignmentId?: string;
  verdict?: ReviewVerdict;
}

export interface HistorySearch {
  query?: string;
  regex?: string;
  in?: EntryKind[];
  tool?: string;
  call?: string;
  folder?: string;
  session?: string;
  message?: string;
  since?: number;
  until?: number;
  depth?: "main" | "subagents";
  caseSensitive?: boolean;
  project?: string;
  restrictToProject?: boolean;
  limit: number;
  offset: number;
  lines?: number;
  context?: number;
}

export type ObjectiveFilter = { area?: string; status?: string; archived?: boolean };
type IssueTarget = Pick<IssuePatch, "id" | "module" | "group">;
export type ToolResult = string | Promise<string>;

export type PanelCaller = string | { workspaceId: string };

export interface PanelApi {
  projectStatus(projectId: string, dispatch?: string): Promise<string>;
  startSession(projectId: string, args: StartSessionArgs, callId?: string): ToolResult;
  editReview(projectId: string, sessionId: string, args: ReviewEdit): ToolResult;
  manageWork(projectId: string, sessionId: string, args: ManageWork, callId?: string): ToolResult;
  readSession(
    caller: PanelCaller,
    sessionId: string,
    count: number,
    around?: string,
    tools?: boolean,
    start?: boolean,
    restrictToProject?: boolean,
  ): Promise<string>;
  searchHistory(caller: PanelCaller, search: HistorySearch): Promise<string>;
  readEntry(
    caller: PanelCaller,
    entry: number | string,
    from: number,
    count: number,
    fromChar: number,
    restrictToProject?: boolean,
  ): Promise<string>;
  queryHistory(
    caller: PanelCaller,
    query: string,
    project?: string,
    restrictToProject?: boolean,
  ): Promise<string>;
  messageSession(projectId: string, sessionId: string, text: string): string;
  stopSession(projectId: string, sessionId: string): string;
  archiveSession(projectId: string, sessionId: string): string;
  listObjectives(
    caller: PanelCaller,
    filter: ObjectiveFilter,
    project?: string,
    restrictToProject?: boolean,
  ): string;
  readObjective(
    caller: PanelCaller,
    id: string,
    project?: string,
    restrictToProject?: boolean,
  ): Promise<string>;
  // sessionId: the worker session that made the call, if one did.
  writeObjective(projectId: string, patch: ObjectivePatch, sessionId?: string): Promise<string>;
  addItems(
    projectId: string,
    objectiveId: string,
    tasks: string[],
    decisions: string[],
  ): ToolResult;
  updateItem(
    projectId: string,
    objectiveId: string,
    itemId: string,
    patch: ItemPatch,
    sessionId?: string,
  ): ToolResult;
  deleteObjective(projectId: string, id: string): ToolResult;
  listIssues(
    caller: PanelCaller,
    filter: IssueFilter,
    project?: string,
    restrictToProject?: boolean,
  ): string;
  readIssue(
    caller: PanelCaller,
    target: IssueTarget,
    project?: string,
    restrictToProject?: boolean,
  ): Promise<string>;
  // sessionId: the worker session that made the call, if one did.
  writeIssues(projectId: string, patches: IssuePatch[], sessionId?: string): Promise<string>;
  writeIssueGroup(projectId: string, patch: GroupPatch): ToolResult;
  closeIssues(projectId: string, ids: string[], fixedBy: string): ToolResult;
  listProjects(caller: PanelCaller): string;
  messageProject(caller: PanelCaller, targetId: string, text: string): string;
  listNotes(projectId: string): NoteSummary[];
  readNote(projectId: string, slug: string): Note;
  writeNote(
    projectId: string,
    slug: string,
    content: string,
    expectedVersion?: string | null,
  ): Promise<NoteSummary>;
  workerReport(
    workspaceId: string,
    text: string,
    final: boolean,
    finish?: FinishPatch,
    callId?: string,
  ): Promise<string>;
  readReport(workspaceId: string, reportId: string, offset: number): string;
  currentTask(workspaceId: string, objectiveId?: string): Promise<string>;
  // Throws when the session no longer reports to the lead: its write tools
  // may outlive the switch in a running turn.
  checkReporting(workspaceId: string): void;
}

export function uniquePresetNames(names: string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].filter(([, count]) => count === 1).map(([name]) => name);
}

export function selectablePresetNames(names: string[]): string {
  return uniquePresetNames(names)
    .map((name) => JSON.stringify(name))
    .join(", ");
}
