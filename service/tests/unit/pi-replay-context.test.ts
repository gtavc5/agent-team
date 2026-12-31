import { readFileSync } from "node:fs";
import { convertToLlm, ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";
import { contentText, getSystemMessageText } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import {
  projectPiMemory,
  projectStatelessContext,
  replayNeedsCompaction,
} from "../../src/session/pi-replay-context";
import { offlineRuntime } from "./helpers/pi-compaction";
import { testDirectory } from "./helpers/temp-directory";
import { htmlCompaction, recordedMessages } from "./helpers/pi-recordings";

it("counts ACP system sections on a provider switch and after compaction", async () => {
  const runtime = await offlineRuntime();
  const registry = new ModelRegistry(runtime);
  const model = runtime.getModels("openai").find((m) => m.api === "openai-responses")!;
  const { retained, checkpoint, system, followUp } = htmlCompaction();
  const session = SessionManager.inMemory(undefined, undefined, retained);
  const check = (contextWindow: number, activeWork?: string) =>
    replayNeedsCompaction(
      { ...model, contextWindow },
      session,
      registry,
      `${model.provider}/${model.id}`,
      activeWork ? { activeWork, manual: false, references: {} } : undefined,
    );

  // The checkpoint supplies the active system sections absent from the retained messages.
  expect(check(56_000)).toBe(false);
  session.appendMessage(system);
  expect(check(56_000)).toBe(true);
  expect(check(72_000)).toBe(false);

  session.appendCompaction(
    checkpoint.summary,
    checkpoint.firstKeptEntryId,
    checkpoint.tokensBefore,
  );
  session.appendMessage(followUp);
  expect(() => check(72_000)).toThrow(
    "The retained Pi context exceeds the replay budget after compaction",
  );
  expect(check(90_000)).toBe(false);
  const projection = session.buildSessionProjection();
  const visible = projection.messages.filter((m) => m.role !== "system");
  const work = "assignment ".repeat(5000);
  projectStatelessContext(
    visible,
    { activeWork: work, manual: false, references: {} },
    () => projection,
    (type, data) => session.appendCustomEntry(type, data),
  );
  const leaf = session.getLeafId();
  expect(() => check(90_000, "short update")).toThrow(
    "The retained Pi context exceeds the replay budget after compaction",
  );
  expect(session.getLeafId()).toBe(leaf);
});

it("budgets restored Pi resources alongside panel instructions when leaving ACP", async () => {
  const runtime = await offlineRuntime();
  const registry = new ModelRegistry(runtime);
  const model = runtime.getModels("openai").find((m) => m.api === "openai-responses")!;
  const { retained, system } = htmlCompaction();
  const { agent_team_panel, provider_panel, subagent_delegation, ...base } = system.sections!;
  const session = SessionManager.inMemory(undefined, undefined, retained);
  const restored = getSystemMessageText({ ...system, sections: base });
  session.appendMessage({
    ...system,
    sections: {
      ...base,
      project_context: null,
      skills: null,
      agent_team_panel,
      provider_panel,
      subagent_delegation,
    },
  });
  const check = (contextWindow: number, prompt?: string) =>
    replayNeedsCompaction(
      { ...model, contextWindow },
      session,
      registry,
      `${model.provider}/${model.id}`,
      undefined,
      prompt,
    );
  // Either the filtered ACP prompt or the idle base alone fits in this window.
  expect(check(64000)).toBe(false);
  expect(check(64000, restored)).toBe(true);
  expect(check(72000, restored)).toBe(false);
});

it("preserves six serialized prefixes, appends changes and resets work at compaction", () => {
  const root = testDirectory("work-replay-");
  let session = SessionManager.create(root, root);
  const [user, reply] = recordedMessages("basic-turn");
  const { checkpoint } = htmlCompaction();
  const compact = (id: string) =>
    session.appendCompaction(checkpoint.summary, id, checkpoint.tokensBefore);
  compact(session.appendMessage(user));
  const project = (activeWork: string) => {
    const messages = session.buildSessionProjection().messages.filter((m) => m.role !== "system");
    return projectStatelessContext(
      messages,
      { activeWork, references: {}, manual: false },
      () => session.buildSessionProjection(),
      (type, data) => session.appendCustomEntry(type, data),
    );
  };
  const turn = (work: string) => {
    session.appendMessage(user);
    const sent = project(work);
    session.appendMessage(reply);
    return convertToLlm([...sent, reply]);
  };
  let prefix = turn("first assignment");
  for (let i = 0; i < 6; i++) {
    session = SessionManager.open(session.getSessionFile()!);
    const next = turn("first assignment");
    expect(JSON.stringify(next.slice(0, prefix.length)) === JSON.stringify(prefix)).toBe(true);
    expect(next).toHaveLength(prefix.length + 2);
    prefix = next;
  }
  const changed = turn("corrected assignment");
  expect(changed.slice(0, prefix.length)).toEqual(prefix);
  expect(changed).toHaveLength(prefix.length + 3);
  expect(JSON.stringify(changed.at(-3))).toContain("corrected assignment");
  const reverted = turn("first assignment");
  expect(reverted.slice(0, changed.length)).toEqual(changed);
  expect(JSON.stringify(reverted.at(-3))).toContain("first assignment");
  const retained = session
    .getBranch()
    .find((e) => e.type === "message" && e.message.role === "assistant")!;
  compact(retained.id);
  const fresh = turn("first assignment");
  expect(JSON.stringify(fresh[0])).toContain("<summary>");
  expect(JSON.stringify(fresh)).not.toContain("corrected assignment");
  expect(JSON.stringify(fresh).match(/first assignment/g)).toHaveLength(1);
  expect(JSON.stringify(fresh.at(-3))).toContain("first assignment");
});

it("replans ephemeral memory after compaction and JSONL reopen without duplicating work", async () => {
  const runtime = await offlineRuntime();
  const model = runtime.getModels("openai").find((m) => m.api === "openai-responses")!;
  const root = testDirectory("memory-replay-");
  let session = SessionManager.create(root, root);
  const [user, reply] = recordedMessages("basic-turn");
  const { checkpoint, followUp } = htmlCompaction();
  if (user.role !== "user") throw Error("Missing user prompt");
  session.appendCompaction(
    checkpoint.summary,
    session.appendMessage(user),
    checkpoint.tokensBefore,
  );
  session.appendMessage(reply);
  session.appendMessage(followUp);
  const project = () =>
    projectStatelessContext(
      session.buildSessionProjection().messages.filter((m) => m.role !== "system"),
      { activeWork: "current assignment", manual: false, references: {} },
      () => session.buildSessionProjection(),
      (type, data) => session.appendCustomEntry(type, data),
    );
  const plan = () =>
    Promise.resolve({ traceId: "one", prefix: "memory prefix", tail: "memory tail" });
  const first = await projectPiMemory(project(), model, "", plan);
  expect(first.injected).toBe(true);
  expect(JSON.stringify(first.messages[0])).toContain("memory prefix");
  expect(JSON.stringify(first.messages.at(-2))).toContain("memory tail");
  expect(first.messages.at(-1)).toEqual(followUp);
  expect((await projectPiMemory(first.messages, model, "", plan)).messages).toEqual(first.messages);
  const file = session.getSessionFile()!;
  expect(readFileSync(file, "utf8")).not.toMatch(/memory prefix|memory tail|yaat-memory/);
  session = SessionManager.open(file);
  const next = await projectPiMemory(project(), model, "", (request) => {
    expect(request.compacted).toBe(true);
    expect(request.recentTurns).toEqual([contentText(user.content), contentText(followUp.content)]);
    expect(request.lastUserTurn).toBe(contentText(followUp.content));
    return Promise.resolve({ traceId: "two", prefix: "", tail: "replacement" });
  });
  expect(JSON.stringify(next.messages)).not.toMatch(/memory prefix|memory tail/);
  expect(JSON.stringify(next.messages).match(/current assignment/g)).toHaveLength(1);
  expect(JSON.stringify(next.messages.at(-2))).toContain("replacement");
  expect(
    (await projectPiMemory(next.messages, { ...model, contextWindow: 100 }, "", plan)).messages,
  ).toEqual(project());
});
