import { expect, it } from "vitest";
import type { StreamEvent } from "../../src/session/types";
import { entriesOf } from "../../src/workspace/history-index";
import { formatPiToolUse } from "../../src/session/pi-tool-format";
import { childTrace, historyMessage as msg, setupHistory } from "./helpers/history";

it("indexes a child's summary as said text without duplicating a legacy trace answer", () => {
  const summary = "The final answer";
  for (const events of [[], [{ kind: "text", content: summary }]] as StreamEvent[][]) {
    const card = childTrace("child", "Child", events);
    card.subagent!.summary = summary;
    const answers = entriesOf(msg("m", "", 1, { events: [card] })).filter(
      (entry) => entry.kind === "said",
    );
    expect(answers).toEqual([
      {
        kind: "said",
        role: "subagent",
        tool: null,
        depth: 1,
        subagentTaskId: "child",
        text: summary,
      },
    ]);
  }
});

it("distinguishes sibling A from B for deep parameter and output markers", async () => {
  const { history, save } = setupHistory();
  const paramToken = "history-param-marker-q7v9";
  const outputToken = "history-output-marker-z4k8";
  const sibling = (id: string, note: string, toolResult: string) =>
    childTrace(id, id, [
      { kind: "text", content: `shared-child-search-marker from ${id}` },
      {
        kind: "tool_use",
        ...formatPiToolUse("read", { path: "/tmp/shared.ts", note }),
        toolUseId: id,
        toolResult,
      },
    ]);
  save("s", [
    msg("dual", "parent entry", 1, {
      events: [
        sibling("call-1:0", paramToken, outputToken),
        sibling("call-1:1", "other input", "other output"),
      ],
    }),
  ]);

  for (const [token, kind] of [
    [paramToken, "tool_call"],
    [outputToken, "tool_output"],
  ] as const) {
    const result = await history.search({ terms: [token], depth: "subagents", limit: 20 });
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({
      kind,
      depth: 1,
      subagentTaskId: "call-1:0",
    });
    const line = result.hits[0].lines.find((line) => line.text.includes(token));
    expect(line?.n).toBeGreaterThan(kind === "tool_call" ? 1 : 0);
    const readEntry = await history.read(result.hits[0].entry, 1, 100);
    expect(readEntry).toMatchObject({
      kind,
      depth: 1,
      subagentTaskId: "call-1:0",
    });
  }

  const filtered = await history.search({
    terms: ["shared-child-search-marker"],
    depth: "subagents",
    subagentTaskId: "call-1:0",
    limit: 20,
  });
  expect(filtered.hits).toHaveLength(1);
  expect(filtered.hits[0].lines[0].text).toContain("from call-1:0");
});
