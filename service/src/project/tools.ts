import { questionTool, type QuestionDialogs } from "../session/questions";
import { z } from "zod";
import { definedFields as defined } from "../session/types";
import type { AgentPreset } from "../config/presets";
import { ENTRY_KINDS, type EntryKind } from "../workspace/history-index";
import { NOTE_SLUG_PATTERN, type Note, type NoteSummary } from "./notes";
import type { Project } from "./store";
import {
  LIMITS,
  OBJECTIVE_STATUSES,
  PRIORITIES,
  TASK_STATES,
  type ObjectiveStatus,
  type Priority,
  type TaskState,
} from "./objectives";
import { EVIDENCE, ISSUE_STATES, ISSUE_TEXT_LIMIT } from "./issues";
import type { GroupPatch, IssueFilter, IssuePatch } from "./issue-board";

// Instructions and role-scoped tools delivered through Pi's panel bridge or
// Codex app-server. All session roles can ask the user.

export interface PanelTool {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  strictArgs?: boolean;
  handler: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    callId?: string,
    dialogs?: QuestionDialogs,
  ) => Promise<string>;
  // Refused to the session's subagents, which inherit its tools, with this
  // as the reason: the call speaks for the session itself.
  subagentRefusal?: string;
}

export interface PanelToolset {
  instructions: string;
  tools: PanelTool[];
}

export interface StartSessionArgs {
  title: string;
  cwd: string;
  task: string;
  preset?: string;
  model?: string;
  effort?: string;
  objectiveId?: string;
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

// What a worker's finish_task also writes: its objective's new context.
export interface FinishPatch {
  context?: string;
  objectiveId?: string;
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
  limit: number;
  offset: number;
  lines?: number;
  context?: number;
}

export interface PanelApi {
  projectStatus(projectId: string): Promise<string>;
  startSession(projectId: string, args: StartSessionArgs): string | Promise<string>;
  readSession(
    projectId: string,
    sessionId: string,
    count: number,
    around?: string,
    tools?: boolean,
    start?: boolean,
  ): Promise<string>;
  searchHistory(projectId: string, search: HistorySearch): Promise<string>;
  readEntry(
    projectId: string,
    entry: number,
    from: number,
    count: number,
    fromChar: number,
  ): Promise<string>;
  queryHistory(projectId: string, query: string, project?: string): Promise<string>;
  messageSession(projectId: string, sessionId: string, text: string): string;
  stopSession(projectId: string, sessionId: string): string;
  archiveSession(projectId: string, sessionId: string): string;
  listObjectives(
    projectId: string,
    filter: { area?: string; status?: string; archived?: boolean },
  ): string;
  readObjective(projectId: string, id: string): Promise<string>;
  // sessionId: the worker session that made the call, if one did.
  writeObjective(projectId: string, patch: ObjectivePatch, sessionId?: string): Promise<string>;
  addItems(
    projectId: string,
    objectiveId: string,
    tasks: string[],
    decisions: string[],
  ): string | Promise<string>;
  updateItem(
    projectId: string,
    objectiveId: string,
    itemId: string,
    patch: ItemPatch,
    sessionId?: string,
  ): string | Promise<string>;
  deleteObjective(projectId: string, id: string): string | Promise<string>;
  listIssues(projectId: string, filter: IssueFilter): string;
  readIssue(
    projectId: string,
    target: { id?: string; module?: string; group?: string },
  ): Promise<string>;
  // sessionId: the worker session that made the call, if one did.
  writeIssues(projectId: string, patches: IssuePatch[], sessionId?: string): Promise<string>;
  writeIssueGroup(projectId: string, patch: GroupPatch): string | Promise<string>;
  closeIssues(projectId: string, ids: string[], fixedBy: string): string | Promise<string>;
  listProjects(projectId: string): string;
  messageProject(projectId: string, targetId: string, text: string): string;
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
  currentTask(workspaceId: string, objectiveId?: string): Promise<string>;
  // Throws when the session no longer reports to the lead: its write tools
  // may outlive the switch in a running turn.
  checkReporting(workspaceId: string): void;
}

const run = (fn: () => string | Promise<string>) => new Promise<string>((ok) => ok(fn()));

function optional<T extends z.ZodType>(schema: T, description?: string): z.ZodOptional<T> {
  const field = schema.optional();
  return description === undefined ? field : field.describe(description);
}

const textField = (description?: string) => optional(z.string(), description);
const boolField = (description?: string) => optional(z.boolean(), description);

function tool(
  name: string,
  description: string,
  shape: z.ZodRawShape,
  invoke: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    callId?: string,
  ) => string | Promise<string>,
  subagentRefusal?: string,
): PanelTool {
  return {
    name,
    description,
    shape,
    handler: (args, signal, callId) => run(() => invoke(args, signal, callId)),
    ...(subagentRefusal && { subagentRefusal }),
  };
}
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : undefined);
const yes = (value: unknown) => (value === true ? true : undefined);
const numeric = (value: unknown) => (typeof value === "number" ? value : undefined);
const timestamp = (name: string, value: unknown) =>
  typeof value === "string" ? time(name, value) : undefined;
const nonemptyText = (value: unknown) => text(value) || undefined;

type RawArgs = Record<string, unknown>;
type Argument = { schema: z.ZodType; read: (args: RawArgs, name: string) => unknown; key?: string };
type ArgumentFields = Record<string, Argument>;
type Decoded<Fields extends ArgumentFields> = {
  [K in keyof Fields as Fields[K] extends { key: infer Key extends string } ? Key : K]: ReturnType<
    Fields[K]["read"]
  >;
};

const arg = <T>(schema: z.ZodType, coerce: (value: unknown) => T) => ({
  schema,
  read: (args: RawArgs, name: string) => coerce(args[name]),
});
const textArg = (description?: string) => arg(textField(description), text);
const stringArg = (description?: string) =>
  arg(description === undefined ? z.string() : z.string().describe(description), String);
const listArg = (description?: string) => arg(optional(z.array(z.string()), description), list);
const trueArg = (description?: string) => arg(boolField(description), yes);
const enumArg = <T extends string>(schema: z.ZodType<T>, description?: string) =>
  arg(optional(schema, description), (value) => text(value) as T | undefined);
const enumListArg = <T extends string>(schema: z.ZodType<T>) =>
  arg(optional(z.array(schema)), (value) => (Array.isArray(value) ? (value as T[]) : undefined));

function argumentObject<Fields extends ArgumentFields>(fields: Fields) {
  const entries = Object.entries(fields);
  return {
    shape: Object.fromEntries(entries.map(([name, field]) => [name, field.schema])),
    // Transports validate first; decoding still preserves the handlers' raw coercions.
    read: (args: Record<string, unknown>) =>
      defined(
        Object.fromEntries(
          entries.map(([name, field]) => [field.key ?? name, field.read(args, name)]),
        ),
      ) as Decoded<Fields>,
  };
}

function objectTool<Fields extends ArgumentFields>(
  name: string,
  description: string,
  fields: Fields,
  invoke: (args: Decoded<Fields>) => string | Promise<string>,
): PanelTool {
  const { shape, read } = argumentObject(fields);
  return tool(name, description, shape, (args) => invoke(read(args)));
}

// UTC unless the time says otherwise, as the history prints them.
function time(name: string, value: string): number {
  const t = Date.parse(/T\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(value) ? `${value}Z` : value);
  if (Number.isNaN(t)) throw new Error(`${name}: not a date or time: ${value}`);
  return t;
}

// What the history tools reach, the lead's and its workers' alike.
const HISTORY =
  "When you or the user refer to past work, search_history finds it in every recorded session; read_entry and read_session read on from a hit.";

// What the board and the notes hold, the lead's and its workers' alike.
const LIVE =
  "The board and the notes hold only what is live: what is being worked on, what is left, what is undecided. Rewrite context in a few lines of current state; history keeps what was said and done, git what changed. Copy nothing the code, git or CI can tell; a settled decision that shapes the code goes in the repository too. Delete what is obsolete; done work goes with its objective, which the lead deletes. A dropped objective keeps its title and reason only. Contexts and issues say when and at which commit they were written: check them against the code before acting on them.";

const ISSUES =
  "Known defects are the project's issues; write_issues says how they are kept and fixed.";

const INTERNAL_ENGLISH_RULE =
  "Write repository artifacts, project-board entries, and agent-to-agent instructions and reports in English unless the user explicitly asks for another language for that content. Preserve quoted user text, identifiers, paths, and error messages verbatim.";

// How the panel's agents talk to the user and keep internal writing consistent.
export function languageInstructions(language?: string): string[] {
  const userLanguage = language?.trim();
  return [
    userLanguage
      ? `Write chat messages addressed to the user, including questions and summaries, in ${userLanguage}. ${INTERNAL_ENGLISH_RULE}`
      : INTERNAL_ENGLISH_RULE,
  ];
}

const ENGINEERING_JUDGMENT =
  "Check the code and facts before advising or acting, and aim for the cleanest result the codebase warrants. Handle small, reversible improvements yourself; if an approach costs more than it is worth, leaks internal mechanics, weakens existing behavior, or changes a core design or public contract, say plainly why it falls short and what you recommend instead—and still answer what to do now, with a verified fallback and its trade-off or the exact blocker.";

function panelInstructions(language?: string): string[] {
  return [
    ...languageInstructions(language),
    ENGINEERING_JUDGMENT,
    "For blocking decisions, use the panel question tool. If unavailable, ask in chat and wait.",
  ];
}

export function standaloneToolset(language?: string): PanelToolset {
  return { instructions: panelInstructions(language).join("\n\n"), tools: [questionTool] };
}

function uniquePresetNames(names: string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].filter(([, count]) => count === 1).map(([name]) => name);
}

export function selectablePresetNames(names: string[]): string {
  return uniquePresetNames(names)
    .map((name) => JSON.stringify(name))
    .join(", ");
}

export function leadToolset(
  api: PanelApi,
  project: Project,
  notesDir: string,
  models: string[],
  agentPresets: Array<Pick<AgentPreset, "name" | "model" | "effort" | "when_to_use">> = [],
  language?: string,
): PanelToolset {
  const id = project.id;
  const uniqueNames = new Set(uniquePresetNames(agentPresets.map((preset) => preset.name)));
  const selectablePresets = agentPresets.filter((preset) => uniqueNames.has(preset.name));
  const presets = selectablePresets
    .map(({ name, model, effort }) => {
      const defaults = [model, effort && `effort ${effort}`].filter(Boolean).join(", ");
      return `${JSON.stringify(name)}${defaults ? ` (${defaults})` : ""}`;
    })
    .join(", ");
  const dispatchHints = selectablePresets
    .flatMap(({ name, when_to_use }) => {
      const hint = when_to_use?.trim();
      return hint ? [`${JSON.stringify(name)}: ${hint}`] : [];
    })
    .join("; ");
  return {
    instructions: [
      `You are the lead agent of the project "${project.name}" (${project.root ? `repository ${project.root}` : "no Git repository"}).`,
      ...panelInstructions(language),
      "Judge proposals by long-term fit, near-term feasibility, priority and direction. Explain factors that change your recommendation. Give your preference and trade-offs between sound designs. When a worker flags a broken premise or forced hack, verify the facts and revise the plan or ask the user.",
      [
        'Discussion alone does not authorize work. Act or dispatch only on explicit execution or rework requests; "You" lets you choose who executes unless the user names this session or a worker.',
        "Stay lightweight: answer facts and questions settled by existing evidence, update the board/notes, and make small, settled edits directly here without creating a worktree, objective, or worker.",
        "Delegate substantial work — authorized investigations needing reproduction, capture, or multi-clue tracing, plus branch/PR work, multi-file changes, slow/full test runs, visual checks, and non-trivial rework — using worktrees for code changes to keep main clean, unless asked to keep it here; hand off inline work if it grows.",
        "Check project_status. Prefer message_session to an idle reporting worker whose context fits; otherwise use start_session. Give the worker a self-contained task and tell the user which session owns it.",
        "Use message_session only to route authorized work (including user-confirmed rework scope or acceptance criteria), pass on outside requests, or recover an eligible worker's turn as described below. Never message just to ask for a report.",
        "Use preset defaults and dispatch hints to judge task fit. Choose the best fit for each task. Reuse a preset for similar tasks; when capacity is constrained, choose another suitable provider. Override model or effort when needed.",
      ].join("\n"),
      [
        "Sessions the user made or switched off do not report (project_status marks them): not yours to message, stop or archive.",
        "No panel notice if the user writes to a reporting worker after your message or stops its turn. Leave it alone unless the user explicitly asks you to continue or rework there: use message_session, not a duplicate. Surface ownership or worktree blockers instead of silently starting another worker.",
        "A “Your turn” badge alone does not block dispatch; check project_status. Do not message a worker with a pending dialog. If a worker asks the user a question, tell them which session is waiting; do not answer for the user, relay, chase, or poll.",
      ].join("\n"),
      [
        "[From session …]: Finished reports move the worker's tasks to review. Mark completed tasks done (dropped if called off). If the user's agreed plan has a next step that can proceed, carry it out before summarizing the result in one sentence; ask only about a decision that blocks that step. Inspect the session (read_session) or diff only when unclear or risky. Tell the user what looks missing or wrong so they can take it up with the worker. Surface progress only if it changes the plan.",
        "[From the panel, about session …]: The worker's turn on your message failed or it answered your later message without finish_task. Retry a failed turn at most once; if it fails again, tell the user. The panel carries on a turn cut off by a restart; if cut off a second time, tell the worker to carry on.",
      ].join("\n"),
      "Keep finished idle sessions visible so the user can inspect or continue them. Use archive_session to clear an idle session from the active list when reusing or removing its worktree or when the user asks.",
      [
        "The board holds one objective per piece of work. Workers record what changes the plan and the context when they finish: read the board or the session for progress.",
        "Record what the user decides with you, in passing too. Move tasks through todo → doing → review → done, record decision outcomes, and use update_item to remove obsolete tasks or decisions.",
      ].join(" "),
      LIVE,
      ISSUES,
      `Use list_notes, read_note and write_note for designs and plans under ${notesDir} that outlive one task.`,
      "Other projects have leads of their own: list_projects shows them, message_project sends one a message without waiting. Its answer arrives later as a message from that project.",
      HISTORY,
    ].join("\n\n"),
    tools: [
      questionTool,
      projectStatusTool(api, id),
      ...notesTools(api, id),
      objectTool(
        "start_session",
        `Start a worker: a session in cwd whose first message is task. Investigations can hand off the symptom, existing evidence, and question directly—root cause is the deliverable, not a dispatch prerequisite, and read-only evidence gathering needs no feature branch. ${project.root ? "cwd is the repository or a worktree, reused: one whose sessions are idle or archived (project_status), clean, its branch merged or pushed; archive its idle session, then git -C <worktree> switch -c <branch> origin/main for code changes. A new worktree only when all are taken, at most four unless the user wants more." : "Use an existing directory; this project has no Git worktrees."} Models: ${models.join(", ") || "none available"}.${presets ? ` Presets: ${presets}.` : ""}${dispatchHints ? ` Dispatch hints: ${dispatchHints}.` : ""}`,
        {
          title: stringArg(),
          cwd: stringArg(),
          task: stringArg(),
          preset: textArg(
            "Exact preset name; pins identity and supplies model and effort defaults",
          ),
          model: textArg(
            models.length
              ? `Model override. Default ${models[0]} unless set by the preset`
              : "Model override. No models are available.",
          ),
          effort: arg(textField("Reasoning effort override, one the model supports"), nonemptyText),
          objective_id: { ...textArg(), key: "objectiveId" },
          task_id: { ...textArg("Doing now, review when it finishes"), key: "taskId" },
          isolated: trueArg(
            "For one self-contained task: the worker gets only report_progress, finish_task and current_task, sees its own tasks and nothing else of the project, and writes no context: you keep its objective's",
          ),
        },
        (args) => api.startSession(id, args),
      ),
      ...historyTools(api, id),
      tool(
        "message_session",
        "Message a worker (queued if busy), in the cases your instructions name; its answer comes back as a report or a notice from the panel.",
        { session_id: z.string(), message: z.string() },
        (a) => api.messageSession(id, String(a.session_id), String(a.message)),
      ),
      tool(
        "stop_session",
        "Stop a worker's turn and drop your messages queued for it.",
        { session_id: z.string() },
        (a) => api.stopSession(id, String(a.session_id)),
      ),
      tool(
        "archive_session",
        "Clear an idle worker from the active list. Its history stays available; a new message restores the session.",
        { session_id: z.string() },
        (a) => api.archiveSession(id, String(a.session_id)),
      ),
      ...boardTools(api, id),
      ...issueTools(api, id),
      tool(
        "delete_objective",
        "Delete an objective that is done, a duplicate or a mistake; depends_on and issue links lose it, its text comes back in the result. Work that will not be done is dropped instead.",
        { id: z.string() },
        (a) => api.deleteObjective(id, String(a.id)),
      ),
      tool("list_projects", "The other projects and whether their lead is busy.", {}, () =>
        api.listProjects(id),
      ),
      tool(
        "message_project",
        "Message another project's lead; an answer comes later as a message.",
        { project_id: z.string(), message: z.string() },
        (a) => api.messageProject(id, String(a.project_id), String(a.message)),
      ),
    ],
  };
}

function projectStatusTool(api: PanelApi, id: string): PanelTool {
  return tool(
    "project_status",
    "Worktrees, worker sessions, active objectives, issues, and the size of the board and notes.",
    {},
    () => api.projectStatus(id),
  );
}

const PROJECT_SCOPE = textArg(
  'Another project\'s sessions, by name or id; "*" every session there is',
);
const HISTORY_DEPTHS = ["main", "subagents"] as const;
const historyDepth = (value: unknown) => HISTORY_DEPTHS.find((depth) => depth === value);
const numberArg = (schema: z.ZodType<number>, fallback: number, description?: string) =>
  arg(optional(schema, description), (value) => Number(value ?? fallback));

// Reading the project's sessions and history, the lead's and its workers'
// alike: nothing here acts on another session.
function historyTools(api: PanelApi, id: string): PanelTool[] {
  return [
    tool(
      "read_session",
      "A session's messages, any project's, live or archived: the last ones, the first (start) or those around a message id; with tools, their tool calls by entry.",
      {
        session_id: z.string(),
        last: optional(z.number().int().min(1).max(50), "How many (6)"),
        start: boolField(),
        around: textField(),
        tools: boolField(),
      },
      (a) =>
        api.readSession(
          id,
          String(a.session_id),
          Number(a.last ?? 6),
          text(a.around),
          a.tools === true,
          a.start === true,
        ),
    ),
    objectTool(
      "search_history",
      "Grep the project's recorded sessions, newest first: a hit is an entry with its matching lines and the ids for read_entry and read_session. Without words or a pattern it lists entries.",
      {
        query: textArg('Words all in the entry, any case; "a phrase" keeps its spaces'),
        regex: textArg("JavaScript, any case unless case_sensitive; ^ and $ at lines"),
        in: arg(
          optional(
            z.array(z.enum(ENTRY_KINDS as [EntryKind, ...EntryKind[]])),
            "Default said; with tool, tool_call and tool_output; with call, tool_output",
          ),
          (value) => (Array.isArray(value) && value.length ? (value as EntryKind[]) : undefined),
        ),
        tool: textArg("Bash, Edit, …, or an MCP tool's own name"),
        call: textArg("Outputs of calls holding this text"),
        folder: textArg(),
        session: textArg(),
        message: textArg("A message id in that session"),
        since: arg(textField("ISO, UTC unless it says"), (value) => timestamp("since", value)),
        until: arg(textField(), (value) => timestamp("until", value)),
        depth: {
          schema: optional(z.enum(HISTORY_DEPTHS)),
          read: (args: RawArgs) => historyDepth(args.depth) ?? historyDepth(args.level),
        },
        level: {
          schema: optional(z.enum(HISTORY_DEPTHS), "Deprecated alias for depth"),
          read: () => undefined,
        },
        lines: arg(optional(z.number().int().min(1).max(50), "Per hit (3)"), numeric),
        context: arg(optional(z.number().int().min(0).max(20), "Around each line (0)"), numeric),
        case_sensitive: { ...arg(boolField(), (value) => value === true), key: "caseSensitive" },
        project: PROJECT_SCOPE,
        limit: numberArg(z.number().int().min(1).max(100), 20, "(20)"),
        offset: numberArg(z.number().int().min(0), 0),
      },
      (search) => api.searchHistory(id, search),
    ),
    objectTool(
      "read_entry",
      "An entry in full, or some of its lines; from_char reads on in a line that was cut.",
      {
        entry: arg(z.number().int(), Number),
        from_line: numberArg(z.number().int().min(1), 1),
        lines: numberArg(z.number().int().min(1).max(2000), 200, "(200)"),
        from_char: numberArg(z.number().int().min(0), 0),
      },
      ({ entry, from_line, lines, from_char }) =>
        api.readEntry(id, entry, from_line, lines, from_char),
    ),
    objectTool(
      "query_history",
      [
        "One read-only SQLite statement over the sessions search_history reaches, at most 200 rows: for counts, grouping, listing sessions.",
        "Tables: sessions(id, name, cwd, project, role, created_at, last_active, archived_at); entries(id, session, message, ts, kind, role, tool, depth, lines, call, duration_ms, text), call being a tool_output's tool_call id; messages(session, id, seq, ts, kind, status, hash, body JSON).",
        "entries_fts: trigram index of entries.text, rowid = entries.id, for words of 3+ characters (shorter: instr). regexp(pattern, text) and iregexp take JavaScript patterns. Times: ms since the epoch.",
      ].join(" "),
      { sql: stringArg(), project: PROJECT_SCOPE },
      ({ sql, project }) => api.queryHistory(id, sql, project),
    ),
  ];
}

// The board's tools, the lead's and its workers' alike. A worker passes its
// session: an objective it creates names it, a task it takes up is its.
function boardTools(api: PanelApi, id: string, sessionId?: string): PanelTool[] {
  return [
    objectTool(
      "list_objectives",
      "The board by area: status, priority, progress, open decisions, blockers; archived lists the old archive, read-only (delete_objective clears it).",
      { area: textArg(), status: enumArg(z.enum(OBJECTIVE_STATUSES)), archived: trueArg() },
      (filter) => api.listObjectives(id, filter),
    ),
    tool("read_objective", "One objective in full.", { id: z.string() }, (a) =>
      api.readObjective(id, String(a.id)),
    ),
    objectTool(
      "write_objective",
      'Create an objective (title, goal) or change one: only the fields given change, "" clears. Dropped, with its reason, keeps only its title and the reason.',
      {
        id: stringArg("area/name"),
        title: textArg(),
        goal: textArg("A sentence or two"),
        status: enumArg(z.enum(OBJECTIVE_STATUSES), "Done work is deleted instead"),
        priority: enumArg(z.enum(PRIORITIES)),
        reason: textArg("For the status or priority; a new one without it clears it"),
        context: textArg(`Where it stands now (≤${LIMITS.context})`),
        depends_on: { ...listArg("The whole list"), key: "dependsOn" },
        notes: textArg(`Links to design docs (≤${LIMITS.notes})`),
      },
      (patch) => api.writeObjective(id, patch, sessionId),
    ),
    tool(
      "add_items",
      "Add tasks and decisions (questions) to an objective.",
      {
        objective_id: z.string(),
        tasks: optional(z.array(z.string()), `One line each (≤${LIMITS.task})`),
        decisions: optional(z.array(z.string()), `≤${LIMITS.decision}`),
      },
      (a) => api.addItems(id, String(a.objective_id), list(a.tasks) ?? [], list(a.decisions) ?? []),
    ),
    objectTool(
      "update_item",
      'Change a task (text, state) or a decision (text, outcome; "" reopens), or remove one that no longer matters.',
      {
        objective_id: stringArg(),
        item_id: stringArg("t1… or d1…"),
        text: textArg(),
        state: enumArg(z.enum(TASK_STATES)),
        outcome: textArg(`≤${LIMITS.decision}`),
        remove: trueArg(),
      },
      ({ objective_id, item_id, ...patch }) =>
        api.updateItem(id, objective_id, item_id, patch, sessionId),
    ),
  ];
}

const issuePatch = argumentObject({
  // An empty id or module is one not given.
  id: arg(textField("Left out, a new one gets the next MM-DD#N"), nonemptyText),
  module: arg(textField("Required for a new one; another moves it"), nonemptyText),
  group: textArg('"" ungroups'),
  state: enumArg(z.enum(ISSUE_STATES)),
  evidence: enumArg(z.enum([...EVIDENCE, ""]), '"" clears'),
  tags: listArg("The whole list"),
  text: textArg(`What goes wrong, how common, where, how to fix (≤${ISSUE_TEXT_LIMIT})`),
  objectives: listArg("The whole list"),
});

// The issues' tools, the lead's and its workers' alike; a worker passes its
// session, whose folder's commit dates what it writes.
function issueTools(api: PanelApi, id: string, sessionId?: string): PanelTool[] {
  return [
    objectTool(
      "list_issues",
      "Open and to-decide issues (unless states) by module and group, one line each.",
      {
        module: textArg(),
        states: enumListArg(z.enum(ISSUE_STATES)),
        evidence: enumListArg(z.enum(EVIDENCE)),
        tag: textArg(),
        objective: textArg(),
        query: textArg("Words in the id or text"),
      },
      (filter) => api.listIssues(id, filter),
    ),
    objectTool(
      "read_issue",
      "An issue in full, or a module or group with its issues.",
      { id: textArg(), module: textArg(), group: textArg() },
      (target) => api.readIssue(id, target),
    ),
    tool(
      "write_issues",
      [
        "Create or change issues, all or none: only the fields given change. Issues are known defects, one file per module, grouped by what one fix settles.",
        "State: open, decision (whether it is a defect is the user's call), accepted (not fixed until a real user hits it). Evidence: R script repro, V probe, H code reading, S still there on an earlier re-test, C another agent's, unchecked. Confirm H or C and raise its evidence before fixing; a fix brings a regression test.",
      ].join(" "),
      { issues: z.array(z.object(issuePatch.shape).strict()) },
      (a) =>
        api.writeIssues(
          id,
          (Array.isArray(a.issues) ? a.issues : []).map(issuePatch.read),
          sessionId,
        ),
    ),
    objectTool(
      "write_issue_group",
      "Create or change a module (no group) or a group: title (a new one needs it), notes on what its issues share, objectives for all of them; remove drops an empty one.",
      {
        module: stringArg(),
        group: arg(textField(), nonemptyText),
        title: textArg(),
        notes: textArg(),
        objectives: listArg("The whole list"),
        remove: trueArg(),
      },
      (patch) => api.writeIssueGroup(id, patch),
    ),
    tool(
      "close_issues",
      "Delete issues whose fix is merged, or that no longer hold; their text comes back in the result.",
      {
        ids: z.array(z.string()),
        fixed_by: z.string().describe("The PR or commit, or why they no longer hold"),
      },
      (a) => api.closeIssues(id, list(a.ids) ?? [], text(a.fixed_by) ?? ""),
    ),
  ];
}

const REPORT_REFUSAL =
  "Only the session's own agent reports to the project's lead. Put this in your final reply instead: it goes to the agent that started you.";

// The project's view a worker gets beside its task: the board, the issues,
// the notes and the history.
function projectView(notesDir: string): string[] {
  return [
    "A board task the lead started you on is doing already; one you take up, set to doing (it becomes yours). finish_task writes the context you pass it and moves your doing tasks to review; before it, delete what your work made obsolete (your own tasks stay). In between, write only when the plan changes: a task found or no longer needed, a decision the user settles with you, new work the user decides on with you, what your work showed elsewhere on the board.",
    "When your work replaces something, remove its obsolete traces across the repository and board. Search by name and keep what still holds. Name obsolete objectives in finish_task so the lead can delete them.",
    LIVE,
    ISSUES,
    `Use list_notes, read_note and write_note for markdown notes under ${notesDir}. When unsure what exactly the task is or what was decided (a long task, a compacted context), call current_task. When your work touches what another session did, read it (project_status, read_session) rather than asking the user.`,
    HISTORY,
  ];
}

// What an isolated worker is told instead.
const OWN_TASK =
  "You work on this one task alone, from what the task, the repository and the messages here say. The project's board, notes, issues, history and other sessions are not yours to look at, through tools or through the files behind them. When unsure what exactly the task is (a long task, a compacted context), call current_task. finish_task moves your tasks on the board to review. When your work replaces something, remove its obsolete traces from the repository and name what it replaced in finish_task.";

// A worker's tools; an isolated one, kept to its own task, gets only those
// that report to the lead and recall the task. One that does not report
// only reads the project.
export function workerToolset(
  api: PanelApi,
  workspaceId: string,
  project: Project,
  notesDir: string,
  isolated = false,
  unreported = false,
  language?: string,
): PanelToolset {
  if (unreported) return ownSessionToolset(api, project, notesDir, !isolated, language);
  return {
    instructions: [
      `You are a session of the project "${project.name}" (${project.root ? `repository ${project.root}` : "no Git repository"}). Its lead agent coordinates the work there and may have started you with a task; the user may also talk to you directly.`,
      ...panelInstructions(language),
      "The task is yours: handle what is within scope yourself, and never ship a hack, drop existing behavior, or weaken tests or snapshots just to finish. If facts invalidate the assigned approach, stop and use report_progress so the lead can revise the plan; for product, taste, or other choices that belong to the user, ask the user—not the lead—in this session using the panel question tool. A task to discuss something with the user is that discussion: start work only when they ask for it.",
      "When the task is done, or the user calls it off, call finish_task once with a concise summary for the lead: what changed, where (branch, commits, PR), what is left, and what your work replaced and where its traces were removed. Use report_progress only for what changes the lead's plans before you finish (the scope changed, the plan proved wrong, a finding that affects other work), not for milestones.",
      "The lead's messages reach you prefixed [From the project lead], the panel's [From the panel]; the rest is the user's. When the lead asks you something after the task, just answer: your reply reaches it once you stop, or at once with report_progress while background work or a scheduled wake-up keeps you going. When the user changes the lead's task, say so in your finish_task summary. Work the lead sends after you finished ends with finish_task too; what the user asks after that needs one only if what you reported no longer holds.",
      ...(isolated ? [OWN_TASK] : projectView(notesDir)),
    ].join("\n\n"),
    tools: [
      questionTool,
      ...reportTools(api, workspaceId, isolated),
      ...(isolated
        ? []
        : [
            ...[
              ...boardTools(api, project.id, workspaceId).filter(
                (t) => t.name !== "read_objective",
              ),
              ...issueTools(api, project.id, workspaceId),
              ...notesTools(api, project.id),
            ].map((t) => (READS.has(t.name) ? t : whileReporting(api, workspaceId, t))),
            projectStatusTool(api, project.id),
            ...historyTools(api, project.id),
          ]),
    ],
  };
}

function notesTools(api: PanelApi, id: string): PanelTool[] {
  const slug = z.string().regex(NOTE_SLUG_PATTERN);
  return [
    tool("list_notes", "List project notes and their versions.", {}, () =>
      JSON.stringify(api.listNotes(id)),
    ),
    tool("read_note", "Read a note and its current version.", { slug }, (a) =>
      JSON.stringify(api.readNote(id, String(a.slug))),
    ),
    objectTool(
      "write_note",
      "Write a project note. Pass its current expected_version, or null to require a new note.",
      {
        slug: arg(slug, String),
        content: stringArg(),
        expected_version: arg(
          optional(
            z
              .string()
              .regex(/^[a-f0-9]{16}$/)
              .nullable(),
          ),
          (value) => value as string | null | undefined,
        ),
      },
      async ({ slug, content, expected_version }) =>
        JSON.stringify(await api.writeNote(id, slug, content, expected_version)),
    ),
  ];
}

const READS = new Set([
  "list_objectives",
  "read_objective",
  "list_issues",
  "read_issue",
  "list_notes",
  "read_note",
]);

function whileReporting(api: PanelApi, workspaceId: string, t: PanelTool): PanelTool {
  return {
    ...t,
    handler: (a, signal, callId) =>
      run(() => {
        api.checkReporting(workspaceId);
        return t.handler(a, signal, callId);
      }),
  };
}

// A session that does not report to the lead only reads the project.
function ownSessionToolset(
  api: PanelApi,
  project: Project,
  notesDir: string,
  showNotes: boolean,
  language?: string,
): PanelToolset {
  return {
    instructions: [
      `You are a session of the project "${project.name}" (${project.root ? `repository ${project.root}` : "no Git repository"}). The user works with you here directly: you do not report to the project's lead and take no work from it.`,
      ...panelInstructions(language),
      `You may read the project: its board (list_objectives, read_objective), its issues (list_issues, read_issue), its sessions (project_status) and their history; you do not write to the board or the issues. ${showNotes ? `Use list_notes and read_note for markdown notes under ${notesDir}. ` : ""}Contexts and issues say when and at which commit they were written: check them against the code before acting on them.`,
      HISTORY,
    ].join("\n\n"),
    tools: [
      questionTool,
      ...[
        ...boardTools(api, project.id),
        ...issueTools(api, project.id),
        ...(showNotes ? notesTools(api, project.id) : []),
      ].filter((t) => READS.has(t.name)),
      projectStatusTool(api, project.id),
      ...historyTools(api, project.id),
    ],
  };
}

// A worker's reports to its lead and its recall of the task. An isolated
// one names no objective and writes no context: it sees neither.
function reportTools(api: PanelApi, workspaceId: string, isolated: boolean): PanelTool[] {
  return [
    tool(
      "report_progress",
      "Tell the lead, briefly, what changes its plans; not milestones.",
      { text: z.string() },
      (a, _signal, callId) =>
        api.workerReport(workspaceId, String(a.text), false, undefined, callId),
      REPORT_REFUSAL,
    ),
    tool(
      "finish_task",
      "Report the task done, or called off, to the lead, once per task; moves your doing tasks to review.",
      {
        summary: z.string(),
        ...(!isolated && {
          context: textField(`Your objective's new context (≤${LIMITS.context})`),
          objective_id: textField("When you work on more than one"),
        }),
      },
      (a, _signal, callId) =>
        api.workerReport(
          workspaceId,
          String(a.summary),
          true,
          defined({ context: text(a.context), objectiveId: text(a.objective_id) }),
          callId,
        ),
      REPORT_REFUSAL,
    ),
    tool(
      "current_task",
      isolated
        ? "Your task, the lead's later messages and your tasks on the board as they stand."
        : "Your task, the lead's later messages and your objectives as they stand; objective_id reads another objective in full.",
      isolated ? {} : { objective_id: textField() },
      (a) => api.currentTask(workspaceId, text(a.objective_id)),
    ),
  ];
}
