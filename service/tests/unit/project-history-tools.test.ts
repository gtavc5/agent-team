// The lead's history tools at their limits: what query_history prints, how
// much read_entry and read_session show, a turn not indexed yet, and a
// worker found by the words of its own task.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect } from "vitest";
import { ProjectStore } from "../../src/project/store";
import type { StreamEvent } from "../../src/session/types";
import { closeHistory, saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { Message, WorkspaceState } from "../../src/workspace/types";
import { historyMessage, userMessage } from "./helpers/history";
import { savedAgent, seededLeadTool, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

interface WorkerSeed {
  id: string;
  name: string;
  messages: Message[];
}

async function seedProject(opts?: {
  leadAgents?: WorkspaceState["agents"];
  leadMessages?: Message[];
  workers?: WorkerSeed[];
}) {
  const base = testDirectory("agent-team-history-tools-");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  const root = path.join(base, "repo");
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt, { recursive: true });
  const store = new ProjectStore(base);
  const project = store.create("clice", root);
  project.lead = { workspaceId: "ws-lead", hostId: "local" };
  store.save(project);
  const now = Date.now();
  const ids = ["ws-lead"];
  saveWorkspace(base, {
    id: "ws-lead",
    name: "clice",
    project: "repo",
    hostId: "local",
    cwd: root,
    agents: opts?.leadAgents ?? [savedAgent("a-lead", "Lead", root)],
    createdAt: now,
    archivedAt: null,
    projectLink: { projectId: project.id, role: "lead" },
    messages: opts?.leadMessages ?? [],
  });
  for (const w of opts?.workers ?? []) {
    saveWorkspace(base, {
      id: w.id,
      name: w.name,
      project: "repo",
      hostId: "local",
      cwd: wt,
      agents: [savedAgent(`a-${w.id}`, "Worker", wt)],
      createdAt: now,
      archivedAt: null,
      projectLink: { projectId: project.id, role: "worker" },
      messages: w.messages,
    });
    ids.push(w.id);
  }
  saveIndex(base, ids);
  closeHistory(base);
  const run = await startSeededServer(base);
  const call = seededLeadTool(run.server, "ws-lead");
  return { run, call };
}

describe("the lead's history tools at their limits", () => {
  it("query_history prints NULL, bytes, escaped tabs and newlines, cut cells, and stops at 200 rows", async () => {
    const { run, call } = await seedProject();
    await using _ = run;
    const cells = await call("query_history", {
      sql: "select null as a, x'00ff10' as b, 'x' || char(9) || 'y' || char(10) || 'z' as c, printf('%.*c', 1500, 'q') as d, 3.5 as e",
    });
    expect(cells.split("\n")).toEqual([
      "a\tb\tc\td\te",
      `NULL\t<3 bytes>\tx  y\\nz\t${"q".repeat(1000)}…(500 more)\t3.5`,
      "(1 rows)",
    ]);
    const many = await call("query_history", {
      sql: "with recursive c(x) as (select 1 union all select x + 1 from c where x < 250) select x from c",
    });
    const lines = many.split("\n");
    expect(lines).toHaveLength(202);
    expect(lines[200]).toBe("200");
    expect(lines[201]).toBe("(200 rows, stopped at 200: narrow it or page with limit/offset)");
    const exactly = await call("query_history", {
      sql: "with recursive c(x) as (select 1 union all select x + 1 from c where x < 200) select x from c",
    });
    expect(exactly.split("\n").at(-1)).toBe("(200 rows)");
    expect(await call("query_history", { sql: "select 1 where 0" })).toBe("(no rows)");
  });

  it("read_entry cuts a very long line; read_session lists at most 60 entries a message", async () => {
    const now = Date.now();
    const events: StreamEvent[] = [
      {
        kind: "tool_use",
        content: "**Bash** `cat big`",
        toolName: "Bash",
        toolUseId: "big",
        toolResult: `short\n${"z".repeat(5000)}`,
      },
      ...Array.from({ length: 69 }, (_, i): StreamEvent => ({
        kind: "tool_use",
        content: `**Bash** \`step ${i}\``,
        toolName: "Bash",
        toolUseId: `t${i}`,
        toolResult: `out ${i}`,
      })),
    ];
    const { run, call } = await seedProject({
      workers: [
        {
          id: "ws-w1",
          name: "w",
          messages: [
            userMessage("u1", "go", now),
            historyMessage("m1", "", now + 1, { agentId: "a-ws-w1", events }),
          ],
        },
      ],
    });
    await using _ = run;

    const found = await call("search_history", { query: "zzzz", in: ["tool_output"] });
    const entry = Number(/^- #(\d+) /m.exec(found)![1]);
    const read = await call("read_entry", { entry });
    expect(read.split("\n").slice(1)).toEqual([
      "1: short",
      `2: ${"z".repeat(4000)}…(the line goes on: offset 2 from_char 4000)`,
    ]);
    const rest = await call("read_entry", { entry, offset: 2, from_char: 4000 });
    expect(rest.split("\n").slice(1)).toEqual([`2: ${"z".repeat(1000)}`]);

    const listed = await call("read_session", { session_id: "ws-w1", tools: true });
    expect(listed.match(/^ {2}#\d+ /gm)).toHaveLength(60);
    expect(listed).toContain("(+80 more: search_history with session_id ws-w1 and message_id m1)");
  });

  it("read_session names the recipient in a shared room", async () => {
    const now = Date.now();
    const { run, call } = await seedProject({
      leadAgents: [
        savedAgent("a-lead", "Lead", "."),
        { ...savedAgent("a-reader", "Reader", "."), isDefault: false },
      ],
      leadMessages: [{ ...userMessage("u1", "Check the plan", now), to: "a-reader" }],
    });
    await using _ = run;
    expect(await call("read_session", { session_id: "ws-lead" })).toContain("--- user → Reader ·");
  });

  it("read_session says when a turn's tool calls are not indexed yet", async () => {
    const now = Date.now();
    const { run, call } = await seedProject({
      workers: [{ id: "ws-w1", name: "w", messages: [userMessage("u1", "go", now)] }],
    });
    await using _ = run;
    const worker = run.server["registry"].root("ws-w1")!;
    worker.messages.push(
      historyMessage("m-live", "", now + 1, {
        agentId: "a-ws-w1",
        status: "streaming",
        events: [
          { kind: "tool_use", content: "**Bash** `make`", toolName: "Bash", toolUseId: "t1" },
        ],
      }),
    );
    const read = await call("read_session", { session_id: "ws-w1", tools: true });
    expect(read).toContain("· 1 tool calls ·");
    expect(read).toContain("(not indexed yet)");
  });

  it("search_history finds a worker by the words of its task, even when its title holds them", async () => {
    const now = Date.now();
    const { run, call } = await seedProject({
      workers: [
        {
          id: "ws-w1",
          name: "lexer overflow",
          messages: [userMessage("u1", "fix the lexer overflow", now)],
        },
      ],
    });
    await using _ = run;
    expect(await call("search_history", { query: "overflow?" })).not.toContain("ws-w1");
    expect(await call("search_history", { query: "lexer overflow" })).toContain(
      'ws-w1 "lexer overflow"',
    );
  });
});
