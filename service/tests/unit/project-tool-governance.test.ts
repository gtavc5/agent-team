import { validateToolArguments, type JsonObject, type JsonValue } from "@earendil-works/pi-ai";
import { z } from "zod";
import { Value } from "typebox/value";
import { expect, it, vi } from "vitest";
import { providerCapabilities } from "../../src/session/acp/capabilities";
import { projectToolSchema } from "../../src/acp-provider/mcp/schema";
import {
  asideToolset,
  leadToolset,
  questionOnlyToolset,
  workerToolset,
  type PanelApi,
} from "../../src/project/tools";
import { scheduleMessageTool } from "../../src/project/schedule-tool";
import type { Project } from "../../src/project/store";
import type { NoteSummary } from "../../src/project/notes";
import {
  dispatchPanelTool,
  panelToolset,
  parsePanelToolArgs,
} from "../../src/session/panel-dispatch";
import { panelToolJsonSchema } from "../../src/session/panel-schema";
import type { PanelToolset } from "../../src/session/panel-tools";
import { piFrames } from "../snap/pi-wire";
import { setupWorkerProject } from "./helpers/project-worker";

const project = { id: "p", name: "Project", root: "/repo" } as Project;
const history = ["search_history", "read_entry", "query_history"];
const writes = ["write_issues", "write_issue_group", "write_note"];
const reporting = ["ask_questions", "finish_task", "report_progress", "current_task"];
const reads = ["list_issues", "read_issue", "read_note"];
const worker = (api: PanelApi, isolated = false, unreported = false) =>
  workerToolset(api, "w", project, "notes", isolated, unreported);

it("puts worker wakeups in shared Lead instructions and both dispatch tools", () => {
  const { instructions, tools } = leadToolset({} as PanelApi, project, "notes", []);
  expect(instructions).toMatch(/MUST end your turn.*independent work.*ready step/);
  expect(instructions).toMatch(/blocks .*reports.*wakes you asynchronously/);
  expect(instructions).toMatch(/Never sleep or poll read_session or project_status/);
  expect(instructions).toMatch(/without finish_task.*await the user/);
  for (const name of ["start_session", "manage_session"])
    expect(tools.find((tool) => tool.name === name)?.description).toMatch(
      /asynchronously.*\[From session .*after your turn ends/,
    );
  const acp = providerCapabilities("antigravity-acp").instructions;
  expect(acp).toContain("`schedule`");
  expect(acp).toContain("`ask_question`");
  expect(acp).not.toMatch(/worker reports|start_session|manage_session/);
});

it("publishes exactly the role-scoped eager and deferred catalogs", () => {
  const api = {} as PanelApi;
  function catalog(set: PanelToolset, core: string[], deferred: string[]) {
    const wire = panelToolset(1, set);
    for (const [tier, names] of [
      ["core", core],
      ["deferred", deferred],
    ] as const) {
      expect(
        wire.tools
          .filter((t) => t.tier === tier)
          .map((t) => t.name)
          .sort(),
      ).toEqual([...names].sort());
    }
  }
  catalog(
    leadToolset(api, project, "notes", []),
    [
      "ask_questions",
      "project_status",
      "current_task",
      "start_session",
      "manage_session",
      "stop_session",
      "read_session",
      "read_board",
      "write_objective",
      "write_item",
      "delete_objective",
      "close_issues",
      ...reads,
    ],
    [...writes, ...history, "list_projects", "message_project"],
  );
  catalog(
    worker(api),
    [...reporting, ...reads],
    [
      "project_status",
      "read_session",
      "read_board",
      "write_objective",
      "write_item",
      "close_issues",
      ...writes,
      ...history,
    ],
  );
  catalog(worker(api, true), reporting, []);
  catalog(
    worker(api, false, true),
    ["ask_questions", "current_task", "project_status", "read_session", "read_board", ...reads],
    history,
  );
  expect(worker(api, true, true).tools.some((t) => t.name === "read_note")).toBe(false);

  for (const set of [
    leadToolset(api, project, "notes", []),
    worker(api),
    worker(api, false, true),
  ]) {
    for (const tool of panelToolset(1, set).tools) {
      if (["read_board", "list_issues", "read_issue"].includes(tool.name)) {
        expect(tool.schema.properties?.project).toMatchObject({ type: ["string", "null"] });
        expect(tool.schema.required ?? []).not.toContain("project");
      } else if (!["search_history", "query_history"].includes(tool.name)) {
        expect(tool.schema.properties).not.toHaveProperty("project");
      }
    }
  }
});

function call(set: PanelToolset, name: string, params: unknown, callId = "test") {
  return dispatchPanelTool(
    set,
    { kind: "call", name, params, callId },
    new AbortController().signal,
  );
}
it("enforces board scope at declaration, dispatch and handler boundaries", async () => {
  const readObjective = () => Promise.resolve("full");
  const api = { readObjective, listObjectives: () => "list" } as unknown as PanelApi;
  const set = worker(api);
  const read = set.tools.find((t) => t.name === "read_board")!;
  expect(read.shape).not.toHaveProperty("objective_id");
  await expect(read.handler({ objective_id: "a/b" })).rejects.toThrow(/permitted/);
  expect(await call(set, "read_board", { objective_id: "a/b" })).toMatchObject({ isError: true });
  expect(await call(set, "read_board", { archived: true })).toMatchObject({ text: "list" });
  for (const broad of [leadToolset(api, project, "notes", []), worker(api, false, true)]) {
    for (const filter of [{ area: "a" }, { status: "active" }, { archived: false }]) {
      expect(await call(broad, "read_board", { objective_id: "a/b", ...filter })).toMatchObject({
        isError: true,
      });
    }
    expect(
      await call(broad, "read_board", {
        objective_id: "a/b",
        archived: null,
        area: null,
        status: null,
      }),
    ).toMatchObject({
      text: "full",
    });
  }
});
it("rejects mismatched action fields before running an operation", async () => {
  const operation = vi.fn(() => "ok");
  const api = {
    messageSession: operation,
    archiveSession: operation,
    addItems: operation,
    updateItem: operation,
  } as unknown as PanelApi;
  const set = leadToolset(api, project, "notes", []);
  for (const params of [{ action: "message" }, { action: "archive", message: "" }]) {
    expect(await call(set, "manage_session", { session_id: "w", ...params })).toMatchObject({
      isError: true,
    });
  }
  for (const params of [
    { action: "update" },
    { action: "update", item_id: "t1", tasks: [] },
    { action: "update", item_id: "d1", decisions: [] },
    ...[
      { item_id: "t1" },
      { text: "" },
      { task_state: "todo" },
      { outcome: "" },
      { remove: false },
    ].map((p) => ({ action: "add", ...p })),
  ]) {
    expect(await call(set, "write_item", { objective_id: "a/b", ...params })).toMatchObject({
      isError: true,
    });
  }
  expect(operation).not.toHaveBeenCalled();
});
it("lists or reads notes with a portable schema and enforces full slug validation on the host", async () => {
  const h = await setupWorkerProject({ title: "Writer", task: "Document the design" });
  const set = h.manager.toolsFor(h.worker);
  const wire = panelToolset(1, set);
  for (const name of ["read_note", "write_note"]) {
    expect(wire.tools.find((t) => t.name === name)?.schema).toMatchObject({
      properties: { slug: { pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$" } },
    });
  }
  for (const args of [{}, { slug: null }])
    expect(await call(set, "read_note", args)).toEqual({ text: "[]", isError: false });
  const write = piFrames("panel-tools-roundtrip").find(
    (f) => f.type === "tool_execution_start" && f.toolName === "write_note",
  )!;
  const written = await call(set, "write_note", write.args, write.toolCallId as string);
  expect(written?.isError).toBe(false);
  const summary = JSON.parse(written!.text) as NoteSummary;
  const content = "pi-e2e note body";
  const { version, updatedAt, ...metadata } = summary;
  expect(version).toMatch(/^[a-f0-9]{16}$/);
  expect(updatedAt).toBeTypeOf("number");
  expect(metadata).toEqual({ slug: "design", sizeBytes: Buffer.byteLength(content) });
  const listed = await call(set, "read_note", {});
  expect(listed?.isError).toBe(false);
  expect(JSON.parse(listed!.text)).toEqual([summary]);
  const read = await call(set, "read_note", { slug: "design" });
  expect(read?.isError).toBe(false);
  expect(JSON.parse(read!.text)).toEqual({ ...summary, content });
  for (const slug of ["a..b", "a.Md"]) {
    const result = await call(set, "read_note", { slug });
    expect(result?.isError).toBe(true);
    expect(result?.text).toContain("Bad note slug");
  }
});
// Derive required inputs independently of the wire schema under test.
function padded(field: z.core.$ZodType): JsonValue {
  if (z.safeParse(field, undefined).success) return null;
  if (field instanceof z.ZodObject)
    return Object.fromEntries(
      Object.entries<z.core.$ZodType>(field.shape).map(([k, v]) => [k, padded(v)]),
    );
  if (field instanceof z.ZodArray) return [padded(field.element)];
  if (field instanceof z.ZodEnum) return field.options[0];
  if (field instanceof z.ZodNumber) return 1;
  return "sample";
}

function piArgs(name: string, parameters: z.core.JSONSchema.JSONSchema, args: JsonObject) {
  return validateToolArguments(
    { name, description: name, parameters },
    { type: "toolCall", id: "call", name, arguments: args },
  ) as JsonObject;
}

it("accepts null-padded calls across roles without relaxing required or unknown keys", () => {
  const api = {} as PanelApi;
  const lead = leadToolset(api, project, "notes", []);
  lead.tools.push(scheduleMessageTool(() => "ok"));
  for (const set of [
    lead,
    worker(api),
    worker(api, true, true),
    questionOnlyToolset(),
    asideToolset(api, project, "notes"),
  ]) {
    for (const tool of set.tools) {
      const { name, shape } = tool;
      const args = padded(z.object(shape)) as JsonObject;
      const pi = panelToolJsonSchema(tool, { omitEmptyStringEnums: true });
      expect(JSON.stringify(pi), name).not.toMatch(/"enum":\[[^\]]*""/);
      expect(projectToolSchema(pi), name).not.toHaveProperty("reason");
      expect(piArgs(name, pi, args), name).toEqual(args);
      expect(parsePanelToolArgs(tool, args).success, name).toBe(true);
      if (tool.strictArgs)
        expect(parsePanelToolArgs(tool, { ...args, extra: null }).success, name).toBe(false);
      for (const schema of [pi, panelToolJsonSchema(tool)]) {
        expect(Value.Check(schema, args), name).toBe(true);
        expect(Value.Check(schema, { ...args, extra: null }), name).toBe(false);
        for (const key of schema.required ?? []) {
          const invalid = { ...args, [key]: null };
          expect(Value.Check(schema, invalid), name).toBe(false);
          expect(parsePanelToolArgs(tool, invalid).success, name).toBe(false);
        }
      }
    }
  }
});

it("keeps explicit values distinct from omitted arguments through Pi validation and dispatch", async () => {
  const operation = vi.fn(() => "ok");
  const api = {
    archiveSession: operation,
    addItems: operation,
    writeNote: operation,
    writeIssues: operation,
  } as unknown as PanelApi;
  const set = leadToolset(api, project, "notes", []);
  const wire = panelToolset(1, set);
  const validate = (name: string, args: JsonObject) =>
    piArgs(name, wire.tools.find((t) => t.name === name)!.schema, args);
  const invoke = (name: string, args: JsonObject) => call(set, name, validate(name, args));
  expect(validate("search_history", { context: 0 })).toEqual({ context: 0 });
  const add = { action: "add", objective_id: "a/b", tasks: ["t"] };
  const note = { slug: "design", content: "v1" };
  const archive = { action: "archive", session_id: "w" };
  expect(() => validate("manage_session", { ...archive, extra: null })).toThrow();
  expect(await invoke("manage_session", { ...archive, message: "" })).toMatchObject({
    isError: true,
  });
  const conflicts: JsonObject[] = [{ remove: false }, { text: "" }, { task_state: "todo" }];
  for (const field of conflicts)
    expect(await invoke("write_item", { ...add, ...field })).toMatchObject({ isError: true });
  expect(operation).not.toHaveBeenCalled();

  await invoke("manage_session", { ...archive, message: null });
  await invoke("write_item", { ...add, task_state: null, remove: null });
  await invoke("write_note", { ...note, expected_version: null });
  await invoke("write_issues", {
    issues: [{ id: "01-01#1", group: "", evidence: "", tags: [], issue_state: null }],
  });
  expect(operation.mock.calls).toEqual([
    ["p", "w"],
    ["p", "a/b", ["t"], []],
    ["p", "design", "v1", null],
    ["p", [{ id: "01-01#1", group: "", evidence: "", tags: [] }], undefined],
  ]);
});
