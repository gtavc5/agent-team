import { expect } from "vitest";
import {
  agentMessages,
  compact,
  effort,
  end,
  fixture,
  send,
  switchModel,
  wait,
} from "../fixture.ts";
import { seededPng } from "../pixel.ts";

export default fixture({
  description:
    "paired 0.177.3 session lifecycle: parallel & deferred panel tools, commands, patch, image, subagent, compaction, cross-window model switch, and in-process effort switch",
  model: "gpt-6.3-astra[1m]",
  effort: "low",
  pairedRollout: true,
  files: {
    "notes.txt": "marker: pending\n",
    "sample.png": { base64: seededPng(13).toString("base64") },
  },
  tools: [
    {
      namespace: "panel",
      name: "read_note",
      description: "Read a short project note by slug.",
      inputSchema: {
        type: "object",
        properties: { slug: { type: "string" } },
        required: ["slug"],
        additionalProperties: false,
      },
      reversePair: {
        argMatch: { slug: "alpha" },
        peerArgMatch: { slug: "beta" },
        timeoutMs: 300,
      },
      replyFor: (args) => {
        const slug = typeof args.slug === "string" ? args.slug : "";
        if (slug === "alpha") return "NOTE-ALPHA-101";
        if (slug === "beta") return "NOTE-BETA-202";
        if (slug === "gamma") return "NOTE-GAMMA-303";
        return `Unknown note: ${slug}`;
      },
    },
    {
      namespace: "panel",
      name: "read_issue",
      description: "Read an issue record by id.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      replyFor: (args) => ({
        text: `Policy denied reading issue ${typeof args.id === "string" ? args.id : ""}.`,
        success: false,
      }),
    },
    {
      namespace: "panel",
      name: "search_history",
      description: "Search recorded project history for a literal query.",
      deferLoading: true,
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
      replyFor: (args) => {
        const query = typeof args.query === "string" ? args.query : "";
        if (query === "obsidian") return "History hit: obsidian-9";
        if (query === "quartz") return "History hit: quartz-7";
        return `History hit: ${query}`;
      },
    },
    {
      namespace: "panel",
      name: "schedule_message",
      description: "Manage scheduled messages in this session only.",
      deferLoading: true,
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      replyFor: (args) => `Scheduled (${typeof args.action === "string" ? args.action : ""}): none`,
    },
  ],
  steps: [
    send(
      [
        'Remember the marker "amber-742" throughout this conversation.',
        "",
        "Complete the following tasks in one turn. Use actual tools for every requested operation. Do not simulate results or retry expected failures.",
        "",
        "1. Use update_plan to create a short three-step plan.",
        "",
        "2. Spawn exactly one read-only subagent. Ask it to run `echo SUBAGENT_OK` and report the command output. Continue your own work while it runs.",
        "",
        "3. Issue these independent panel tool calls in parallel:",
        '   - read_note with slug "alpha"',
        '   - read_note with slug "beta"',
        '   - read_issue with id "denied-probe" (an intentional policy denial; do not retry)',
        "",
        "4. Discover and invoke these deferred panel tools:",
        '   - search_history with query "obsidian"',
        '   - schedule_message with action "list"',
        "",
        "5. Run three separate shell commands:",
        "   - echo ok-cmd",
        "   - true",
        "   - exit 2",
        "   The third failure is intentional. Do not retry it.",
        "",
        "6. Send a brief progress update reporting what you have found so far.",
        "",
        '7. Use apply_patch (not shell) to change "pending" to "amber-742" in notes.txt. Then run `cat notes.txt` to verify the actual file content.',
        "",
        "8. Use view_image on sample.png.",
        "",
        "9. Wait for the subagent and collect its result. Update the plan to mark all steps completed.",
        "",
        "10. Finish with one concise summary containing the marker, both note codes, the history hit, the schedule result, both expected failures, the verified file content, the image status and the subagent result.",
      ].join("\n"),
    ),
    wait("idle"),
    compact(),
    wait("result"),
    send(
      [
        "Recall the marker, both note codes and the subagent result from before compaction without rereading the file or the original notes.",
        "",
        'Call read_note with slug "gamma" and search_history with query "quartz".',
        "Reply with the recalled values and both new results in one line.",
      ].join("\n"),
    ),
    wait("idle"),
    end(),
    switchModel("gpt-6-luna", "low"),
    send(
      "Recall the original marker and the gamma note code from our conversation. Do not call any tools. Reply only with: SWITCHED <marker> <gamma-code>",
    ),
    wait("idle"),
    effort("medium"),
    send("Do not call any tools. Reply with the single word MEDIUM."),
    wait("idle"),
  ],
  verify(r) {
    const replies = agentMessages(r);
    expect(replies).toHaveLength(5);
    const [first, compacted, postCompact, switched, med] = replies;
    expect(first.status).toBe("done");

    const card = first.events?.find((e) => e.kind === "subagent_start");
    expect(card?.subagent?.status).toBe("completed");
    expect(card?.subagent?.model).toBe("gpt-6.3-astra");
    expect(card?.subagent?.effort).toBe("low");
    expect(card?.subagent?.summary).toContain("SUBAGENT_OK");

    const firstTools = (first.events ?? []).filter((e) => e.kind === "tool_use");
    expect(
      firstTools.filter((e) => e.toolName === "mcp__panel__read_note").map((e) => e.toolResult),
    ).toEqual(expect.arrayContaining(["NOTE-ALPHA-101", "NOTE-BETA-202"]));
    const deniedIssue = firstTools.find((e) => e.toolName === "mcp__panel__read_issue");
    expect(deniedIssue?.toolResultIsError).toBe(true);
    expect(deniedIssue?.toolResult).toContain("Policy denied");
    expect(
      firstTools.find((e) => e.toolName === "mcp__panel__search_history")?.toolResult,
    ).toContain("obsidian-9");
    expect(
      firstTools.find((e) => e.toolName === "mcp__panel__schedule_message")?.toolResult,
    ).toContain("Scheduled (list): none");

    const bashResults = firstTools
      .filter((e) => e.toolName === "Bash")
      .map((e) => e.toolResult ?? "");
    expect(bashResults.some((out) => out.includes("ok-cmd"))).toBe(true);
    expect(bashResults).toContain("(no output)");
    expect(bashResults.some((out) => out.includes("(exit code 2)"))).toBe(true);

    expect(firstTools.find((e) => e.toolName === "Edit")?.toolResult).toBe("applied");
    const view = firstTools.find((e) => e.toolName === "ViewImage");
    expect(view?.toolResult).toBe("");
    expect(view?.content).toMatch(/^\*\*ViewImage\*\*\s+`[^`]+`$/);

    expect(compacted.events?.some((e) => e.kind === "compact")).toBe(true);
    expect(postCompact.status).toBe("done");
    expect(postCompact.content).toContain("amber-742");
    expect(postCompact.content).toContain("NOTE-ALPHA-101");
    expect(postCompact.content).toContain("NOTE-BETA-202");
    expect(postCompact.content).toContain("SUBAGENT_OK");
    const postTools = (postCompact.events ?? []).filter((e) => e.kind === "tool_use");
    expect(postTools.find((e) => e.toolName === "mcp__panel__read_note")?.toolResult).toBe(
      "NOTE-GAMMA-303",
    );
    expect(
      postTools.find((e) => e.toolName === "mcp__panel__search_history")?.toolResult,
    ).toContain("quartz-7");

    // Same logical thread resumed across the restart on gpt-6-luna with a narrowed window,
    // and in-process effort switch ran on that same resumed session without another restart.
    expect(r.sessions).toHaveLength(2);
    expect(r.sessions[0].sessionId).toBeTruthy();
    expect(r.sessions[1].sessionId).toBe(r.sessions[0].sessionId);
    expect(switched.status).toBe("done");
    expect(switched.content).toContain("SWITCHED amber-742 NOTE-GAMMA-303");
    expect(
      switched.events?.some((e) => e.kind === "notice" && e.content.includes("gpt-6-luna")),
    ).toBe(true);
    expect(first.context?.window).toBe(828400);
    expect(switched.context?.window).toBe(258400);
    expect(switched.context!.window).toBeLessThan(first.context!.window);

    expect(med.status).toBe("done");
    expect(med.content).toContain("MEDIUM");
  },
});
