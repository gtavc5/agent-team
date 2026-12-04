import { expect, it } from "vitest";
import { sessionAttention, summarizeAttention } from "../src/sidebar/attention";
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
