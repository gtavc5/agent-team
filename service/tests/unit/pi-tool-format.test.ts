import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect } from "vitest";
import { piFrames } from "../snap/pi-wire";
import { extractPiToolResultText, formatPiToolUse } from "../../src/session/pi-tool-format";
function restoredMessage(name: string) {
  const file = path.join(__dirname, "../snap/pi/messages", `${name}.jsonl`);
  const [, response] = fs.readFileSync(file, "utf8").trim().split("\n");
  const entry = JSON.parse(response) as { frame: { data: { messages: unknown[] } } };
  return entry.frame.data.messages[0];
}

describe("Pi tool Markdown normalization", () => {
  it("treats null as omitted only for known optional builtin arguments", () => {
    const formatted = formatPiToolUse("grep", { pattern: "a", path: null, extra: null });
    expect(formatted).toEqual(formatPiToolUse("grep", { pattern: "a", extra: null }));
    expect(formatted.content).toContain('"extra": null');
    expect(formatPiToolUse("read", { path: "fixture.ts", limit: 0 }).content).toBe(
      "**Read** `fixture.ts` · limit 0",
    );
  });

  it.each([
    ["openai-read", ""], // Explicit nulls, not omitted keys.
    ["gemini-read", " · offset 1 · limit 120"],
    ["kimi-read", " · offset 500 · limit 165"],
  ])("formats the actual %s call in one line", (name, suffix) => {
    const {
      content: [call],
    } = restoredMessage(name) as {
      content: { name: string; arguments: Record<string, unknown> }[];
    };
    expect(formatPiToolUse(call.name, call.arguments)).toEqual({
      toolName: "read",
      toolSource: "builtin",
      content: `**Read** \`fixture.ts\`${suffix}`,
      toolInput: { tool: "Read", file_path: "fixture.ts" },
    });
  });

  it("formats Write content and extra arguments without losing either", () => {
    const result = formatPiToolUse("write", {
      file_path: "notes.md",
      content: "# Hello",
      expectedVersion: 2,
    });
    expect(result.content.split("\n")[0]).toBe("**Write** `notes.md`");
    expect(result.content).toContain("# Hello");
    expect(result.content).toContain('"expectedVersion": 2');
    expect(result.toolInput).toEqual({ tool: "Write", file_path: "notes.md" });
  });

  it("formats the current Edit schema and keeps only unknown arguments in JSON", () => {
    const result = formatPiToolUse("edit", {
      path: "a.ts",
      edits: [{ oldText: "first\nsecond", newText: "replaced" }],
      extra: true,
    });
    expect(result.content).toBe(
      '**Edit** `a.ts`\n```diff\n- first\n- second\n+ replaced\n```\n```json\n{\n  "extra": true\n}\n```',
    );
    expect(result.toolInput).toEqual({
      tool: "Edit",
      file_path: "a.ts",
      old_string: "first\nsecond",
      new_string: "replaced",
    });
  });

  it("shows multiple Edit replacements in order without inventing file line numbers", () => {
    const result = formatPiToolUse("edit", {
      path: "a.ts",
      edits: [{ oldText: "remove", newText: "" }, null, { oldText: "", newText: "insert" }],
    });
    expect(result.content).toBe(
      "**Edit** `a.ts` · 1 invalid replacement\n```diff\n- remove\n\n+ insert\n```",
    );
    expect(result.toolInput).toEqual({ tool: "Edit", file_path: "a.ts" });
  });

  it.each([
    { oldText: "a", newText: "b" },
    '[{"oldText":"a","newText":"b"}]',
    '{"oldText":"a","newText":"b"}',
  ])("recognizes an Edit argument that Pi normalizes before execution: %j", (edits) => {
    const result = formatPiToolUse("edit", { path: "a.ts", edits, oldText: "c", newText: "d" });
    expect(result.content).toBe("**Edit** `a.ts`\n```diff\n- a\n+ b\n\n- c\n+ d\n```");
  });

  it("normalizes legacy Edit keys while preserving unknown options", () => {
    const {
      path,
      edits: [pair],
    } = piFrames("tools-bash-edit").find(
      (f) => f.type === "tool_execution_start" && f.toolName === "edit",
    )!.args as { path: string; edits: { oldText: string; newText: string }[] };
    const result = formatPiToolUse("edit", {
      file_path: path,
      old_string: pair.oldText,
      new_string: pair.newText,
      replaceAll: true,
    });
    expect(result.toolInput).toEqual({
      tool: "Edit",
      file_path: path,
      old_string: pair.oldText,
      new_string: pair.newText,
    });
    expect(result.content).toContain(
      `**Edit** \`${path}\`\n\`\`\`diff\n- ${pair.oldText}\n+ ${pair.newText}\n\`\`\``,
    );
    expect(result.content).toContain('"replaceAll": true');
  });

  it.each([{}, { timeout: 30 }, { timeout: null }])(
    "formats Bash arguments %j without a summary or JSON block",
    (options) => {
      const result = formatPiToolUse("bash", { command: "npm test", ...options });
      expect(result.content).toBe("**Bash**\n```bash\nnpm test\n```");
      expect(result.timeoutSeconds).toBe(
        typeof options === "object" && "timeout" in options && options.timeout !== null
          ? options.timeout
          : undefined,
      );
    },
  );

  it("shows malformed ls paths and bash timeouts without claiming defaults", () => {
    expect(formatPiToolUse("ls", { path: 123, limit: null }).content).toBe(
      '**Ls**\n```json\n{\n  "path": 123\n}\n```',
    );
    const malformed = formatPiToolUse("bash", { command: "pwd", timeout: "4" });
    expect(malformed.content).toBe(
      '**Bash**\n```bash\npwd\n```\n```json\n{\n  "timeout": "4"\n}\n```',
    );
    expect(malformed.timeoutSeconds).toBeUndefined();
  });

  it("formats Grep with all filters and its path on one line", () => {
    const result = formatPiToolUse("grep", {
      pattern: "needle",
      path: "src",
      glob: "**/*.ts",
      context: 2,
      ignoreCase: true,
      literal: true,
      limit: 10,
    });
    expect(result.content).toBe(
      "**Grep** `needle` in `src` · glob `**/*.ts` · ignore case · literal · context 2 · limit 10",
    );
  });

  it("formats Find with pattern, path and limit on one line", () => {
    const result = formatPiToolUse("find", { pattern: "*.ts", path: "src", limit: 50 });
    expect(result.content).toBe("**Find** `*.ts` in `src` · limit 50");
  });

  it("formats Ls with optional path and limit on one line", () => {
    expect(formatPiToolUse("ls", { path: "src", limit: 50 }).content).toBe(
      "**Ls** `src` · limit 50",
    );
    expect(formatPiToolUse("ls", { limit: 50 }).content).toBe("**Ls** `.` · limit 50");
    expect(formatPiToolUse("ls", { path: "src", hidden: true }).content).toContain(
      '"hidden": true',
    );
  });

  it("normalizes bridge-owned tools and appends arguments absent from the panel first line", () => {
    const result = formatPiToolUse(
      "start_session",
      { title: "Research", cwd: "/tmp/project", task: "Find decoders", priority: 2 },
      new Set(["start_session"]),
    );
    expect(result.toolName).toBe("mcp__panel__start_session");
    expect(result.toolSource).toBe("panel");
    expect(result.content.split("\n")[0]).toBe("**start_session** Research in `/tmp/project`");
    expect(result.content).toContain('"task": "Find decoders"');
    expect(result.content).toContain('"priority": 2');
  });

  it("formats extension and MCP arguments as complete JSON and extracts result blocks", () => {
    for (const [name, source] of [
      ["custom_tool", "extension"],
      ["mcp__docs__search", "mcp"],
    ] as const) {
      const result = formatPiToolUse(name, { query: "pi", limit: 2 });
      expect(result.toolSource).toBe(source);
      expect(result.content.split("\n")[0]).toBe(`**${name}**`);
      expect(result.content).toContain('"query": "pi"');
      expect(result.content).toContain('"limit": 2');
    }
    expect(
      extractPiToolResultText([
        { type: "text", text: "first" },
        { type: "image", data: "not-inline" },
        { type: "text", text: "last" },
      ]),
    ).toBe("first\n[image]\nlast");
  });
});
