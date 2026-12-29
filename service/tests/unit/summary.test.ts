import { describe, it, expect } from "vitest";
import { summarizeEvent, summarizeMessages } from "../../src/workspace/summary";
import { StreamEvent } from "../../src/session/types";
import { Message } from "../../src/workspace/types";
import { userMessage } from "./helpers/history";

const ev = (kind: string, over: Partial<StreamEvent> = {}): StreamEvent =>
  ({ kind, content: "", ...over }) as StreamEvent;

const tool = (
  toolName: string,
  content: string,
  toolResult: string,
  extra: Partial<StreamEvent> = {},
) => summarizeEvent(ev("tool_use", { toolName, content, toolResult, ...extra }));

describe("summarizeEvent", () => {
  it("keeps legacy thinking with an absent body readable", () => {
    const legacy = JSON.parse('{"kind":"thinking","durationMs":5}') as StreamEvent;
    expect(summarizeEvent(legacy)).toEqual({ ...legacy, content: "", contentLength: 0 });
  });
  it("keeps only the first line of a tool call and records the sizes", () => {
    const s = tool("Bash", "**Bash**\n```bash\nnpm test\n```", "x".repeat(5000), {
      toolUseId: "t1",
      contentOffset: 12,
      toolResultIsMarkdown: true,
      durationMs: 1234,
      timeoutSeconds: 10,
    });
    expect(s).toEqual({
      kind: "tool_use",
      content: "**Bash**",
      toolName: "Bash",
      toolUseId: "t1",
      contentOffset: 12,
      toolResultIsMarkdown: true,
      durationMs: 1234,
      timeoutSeconds: 10,
      bodyLength: 29,
      resultLength: 5000,
    });
  });

  it("distinguishes ViewImage placeholders from real four-character results", () => {
    const image = (result: string, file = "/tmp/one.png") =>
      tool("ViewImage", `**ViewImage** \`${file}\``, result);
    for (const toolResult of ["", "done"]) {
      expect(image(toolResult)).toMatchObject({ toolResult, resultLength: toolResult.length });
    }
    const real = image("real");
    expect(real.resultLength).toBe(4);
    expect(real).not.toHaveProperty("toolResult");
    const multiline = image("", "artifacts/one.png\nfinal.png");
    expect(multiline.content.endsWith("…")).toBe(true);
  });

  it("keeps what a panel call sent and got back, as a banner's text, and whether it failed", () => {
    const content = "**manage_session** `ws-9`\n\n> please rebase";
    const message = (content: string, result: string, extra?: Partial<StreamEvent>) =>
      tool("mcp__panel__manage_session", content, result, extra);
    expect(
      message(content, "No session ws-9 in this project", { toolResultIsError: true }),
    ).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__manage_session",
      content,
      bodyLength: content.length,
      toolResult: "No session ws-9 in this project",
      resultLength: 31,
      toolResultIsError: true,
    });
    const long = message("x".repeat(700), "y".repeat(900));
    expect([
      long.content.length,
      long.bodyLength,
      long.toolResult!.length,
      long.resultLength,
    ]).toEqual([600, 700, 600, 900]);
    // The panel's reads stay in the steps: their first line, as any tool.
    expect(
      tool("mcp__panel__read_session", "**read_session** `ws-1`\nmore", "y".repeat(900)),
    ).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__read_session",
      content: "**read_session** `ws-1`",
      bodyLength: "**read_session** `ws-1`\nmore".length,
      resultLength: 900,
    });
  });

  it("preserves schedule_message toolInput and caps create banners while keeping other actions as steps", () => {
    const runAt = Date.parse("2030-01-01T15:10:00.000Z");
    const createContent = "**schedule_message** Schedule message\n\n> Check the build";
    const jsonResult = JSON.stringify({ id: "s1", status: "scheduled", trigger: { runAt } });
    const created = tool("mcp__panel__schedule_message", createContent, jsonResult, {
      toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
    });
    expect(created).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__schedule_message",
      toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
      content: createContent,
      bodyLength: createContent.length,
      resultLength: jsonResult.length,
    });
    expect(created).not.toHaveProperty("toolResult");

    const failed = tool("mcp__panel__schedule_message", createContent, "Schedule time is in past", {
      toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
      toolResultIsError: true,
    });
    expect(failed).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__schedule_message",
      toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
      content: createContent,
      bodyLength: createContent.length,
      toolResult: "Schedule time is in past",
      resultLength: "Schedule time is in past".length,
      toolResultIsError: true,
    });

    const listed = tool(
      "mcp__panel__schedule_message",
      "**schedule_message** List scheduled messages\nextra",
      "[]",
      { toolInput: { tool: "schedule_message", scheduleAction: "list" } },
    );
    expect(listed).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__schedule_message",
      toolInput: { tool: "schedule_message", scheduleAction: "list" },
      content: "**schedule_message** List scheduled messages",
      bodyLength: "**schedule_message** List scheduled messages\nextra".length,
      resultLength: 2,
    });
  });

  it("marks a cut text by a length longer than it, even one character over the cap", () => {
    for (const n of [600, 601, 700]) {
      const text = "e".repeat(n);
      const banner = summarizeEvent(ev("error", { content: text }));
      const call = summarizeEvent(
        ev("tool_use", { toolName: "mcp__panel__finish_task", content: text, toolResult: text }),
      );
      const cut = n > 600;
      expect((banner.contentLength ?? n) > banner.content.length, `banner ${n}`).toBe(cut);
      expect(call.bodyLength! > call.content.length, `call ${n}`).toBe(cut);
      expect(call.resultLength! > call.toolResult!.length, `result ${n}`).toBe(cut);
    }
  });

  it("drops thinking/text/result bodies but keeps their length", () => {
    expect(summarizeEvent(ev("thinking", { content: "long thoughts" }))).toEqual({
      kind: "thinking",
      content: "",
      contentLength: 13,
    });
    expect(summarizeEvent(ev("tool_result", { content: "out", isMarkdown: true }))).toMatchObject({
      contentLength: 3,
      isMarkdown: true,
    });
  });

  it("keeps banners (they are the visible part) with a cap", () => {
    expect(summarizeEvent(ev("notice", { level: "warning", content: "watch out" }))).toEqual({
      kind: "notice",
      content: "watch out",
      level: "warning",
    });
    const cut = summarizeEvent(ev("error", { content: "e".repeat(700) }));
    expect([cut.content.length, cut.contentLength]).toEqual([600, 700]);
  });

  it("reduces subagents to their header and counts", () => {
    const s = summarizeEvent(
      ev("subagent_start", {
        contentOffset: 3,
        subagent: {
          taskId: "t",
          description: "search",
          model: "provider/resolved",
          effort: "high",
          ...{ thinking: "raw", worktree: true, currentTool: "private" },
          agentType: "Explore",
          status: "completed",
          prompt: "look everywhere",
          summary: "found it",
          usage: { totalTokens: 10, toolUses: 2, durationMs: 5 },
          durationMs: 6,
          events: [ev("tool_use"), ev("tool_result")],
        },
      }),
    );
    expect(s.subagent).toEqual({
      taskId: "t",
      description: "search",
      model: "provider/resolved",
      effort: "high",
      agentType: "Explore",
      status: "completed",
      usage: { totalTokens: 10, toolUses: 2, durationMs: 5 },
      durationMs: 6,
      eventCount: 2,
      summary: "found it",
    });
    expect(s.contentOffset).toBe(3);
  });
});

describe("summarizeMessages", () => {
  it("marks summarised messages and leaves event-less ones untouched", () => {
    const plain = userMessage("m", "hi", 0);
    expect(summarizeMessages([plain])[0]).toBe(plain);
    const rich: Message = { ...plain, kind: "agent", events: [ev("thinking", { content: "x" })] };
    const out = summarizeMessages([rich])[0];
    expect(out.detail).toBe("summary");
    expect(out.events![0].content).toBe("");
    expect(rich.events![0].content).toBe("x");
  });

  it("is idempotent on resident summary messages without clobbering original lengths", () => {
    const body = "**Bash**\n```bash\necho hi\n```";
    const rich: Message = {
      ...userMessage("m", "hi", 0),
      kind: "agent",
      events: [
        ev("tool_use", {
          toolName: "Bash",
          toolUseId: "t1",
          content: body,
          toolResult: "r".repeat(2500),
        }),
        ev("thinking", { content: "t".repeat(900) }),
        ev("error", { content: "e".repeat(750) }),
      ],
    };
    const once = summarizeMessages([rich])[0];
    const twice = summarizeMessages([once])[0];
    expect(twice).toEqual(once);
    expect(twice.events![0]).toMatchObject({ bodyLength: body.length, resultLength: 2500 });
    expect(twice.events![1]).toMatchObject({ contentLength: 900 });
    expect(twice.events![2]).toMatchObject({ contentLength: 750 });
  });
});
