// @vitest-environment node
import { expect, it } from "vitest";
import {
  collapsedAttention,
  describeAttention,
  sessionAttention,
  summarizeAttention,
} from "../src/sidebar/attention";
import { agent, project, workspace } from "./helpers/fixtures";

it.each(["working", "waiting"] as const)(
  "suppresses stale failures while %s, not current unread or your-turn cues",
  (state) => {
    const running = workspace("running", { agents: [agent("a", { state })], lastResult: "failed" });
    expect(sessionAttention(running)).toBeUndefined();
    expect(sessionAttention({ ...running, unread: 1 })).toBe("unread");
    expect(sessionAttention({ ...running, unread: 1, awaitsUser: true })).toBe("yourTurn");
    expect(sessionAttention(workspace("idle", { lastResult: "failed" }))).toBe("failed");
  },
);

it("counts each live background session once and excludes active, archived and archived-project sessions", () => {
  const sessions = [
    workspace("active", { unread: 5 }),
    workspace("both", { unread: 8, awaitsUser: true }),
    workspace("unread", { unread: 8, projectLink: { projectId: "p1", role: "lead" } }),
    workspace("failed", { lastResult: "failed" }),
    workspace("archived", { archivedAt: 2, awaitsUser: true }),
    workspace("archived-project", { unread: 4, projectLink: { projectId: "p2", role: "worker" } }),
    workspace("quiet", { unread: 0, lastResult: "done" }),
  ];
  expect(
    summarizeAttention(sessions, "active", [project("p1"), project("p2", { archivedAt: 2 })]),
  ).toEqual({ count: 3, unread: 1, yourTurn: 1, missed: 0, failed: 1 });
});

it("orders mixed background cues consistently on rows, collapsed groups and the menu", () => {
  const unread = workspace("unread", { unread: 5 });
  const waiting = { ...unread, id: "waiting", awaitsUser: true };
  const failed = { ...waiting, id: "failed", lastResult: "failed" as const };
  const missed = workspace("missed", {
    ...failed,
    id: "missed",
    schedules: [
      {
        id: "s",
        workspaceId: "missed",
        text: "Follow up",
        trigger: { kind: "once", runAt: 1 },
        createdAt: 0,
        createdBy: "user",
        status: "missed",
        triggerId: "s",
      },
    ],
  });
  const rows = [missed, failed, waiting, unread];
  expect(rows.map(sessionAttention)).toEqual(["missed", "failed", "yourTurn", "unread"]);
  for (const [i, row] of rows.entries())
    expect(collapsedAttention(rows.slice(i), null)?.category).toBe(sessionAttention(row));
  expect(collapsedAttention(rows, null)?.summary).toBe(
    "1 with missed schedules, 1 failed, 1 need you, 1 unread",
  );
  expect(describeAttention(summarizeAttention(rows, null))).toBe(
    "4 sessions need attention, 1 with missed schedules, 1 failed, 1 your turn, 1 unread",
  );
});
