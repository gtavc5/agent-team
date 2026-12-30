import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { START_SPACING_MS } from "../../src/project/manager";
import { setupProjects, useRecoveryClock } from "./projectHarness";

beforeEach(useRecoveryClock);
afterEach(() => vi.useRealTimers());

async function reviewSession() {
  const h = setupProjects();
  const { lead } = h.create("demo");
  const run = (tool: string, args: Record<string, unknown>) => h.call(lead, tool, args);
  const start = async (title: string, task: string, args: Record<string, unknown>) => {
    await run("start_session", { title, task, cwd: "wt", ...args });
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    return h.workers().at(-1)!;
  };
  const reviewer = await start("Reviewer", "Await drafts", { isolated: true });
  h.endTurn(reviewer);
  const assign = (task: string, work: Record<string, unknown> = {}) =>
    start("Author", task, { review_session_id: reviewer.id, ...work });
  return { ...h, reviewer, start, run, assign };
}

async function freeFormReview() {
  const h = await reviewSession();
  return { ...h, author: await h.assign("Summarize the solver limits") };
}

it("supplies the free-form task and scoped corrections to an isolated reviewer across recall", async () => {
  const h = await freeFormReview();
  h.endTurn(h.author);
  await h.author.sendMessage("Include boundary n=0. Send the result.");
  await h.call(h.author, "finish_task", { summary: "Bound for n>=0" });
  h.endTurn(h.author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.author.sendMessage("Unrelated follow-up");
  for (const text of [
    h.session(h.reviewer).sent.at(-1),
    await h.call(h.reviewer, "current_task"),
  ]) {
    expect(text).toContain("Summarize the solver limits");
    expect(text).toContain("Include boundary n=0");
    expect(text).toContain("Bound for n>=0");
    expect(text).not.toMatch(
      /read_session\(|Unrelated follow-up|Verify and challenge|uncommitted bytes unverified/,
    );
  }
});

it.each([true, false])(
  "keeps a new reviewer on the current draft when prior findings are readable=%s",
  async (readable) => {
    const h = await freeFormReview();
    await h.call(h.author, "finish_task", { summary: "Draft v1" });
    h.endTurn(h.author);
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    const finding = "Missing upper bound. " + "a".repeat(4096) + "End of findings.";
    await h.call(h.reviewer, "finish_task", { summary: finding, verdict: "rework" });
    h.endTurn(h.reviewer);
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    const rework = h.author.messages.find((m) => m.assignment?.evidenceReportId)!;
    const report_id = rework.assignment!.evidenceReportId!;
    const replacement = await h.start("Replacement", "Review updates", { isolated: true });
    h.endTurn(replacement);
    await h.run("manage_session", {
      action: "review",
      session_id: h.author.id,
      assignment_id: rework.id,
      review_session_id: replacement.id,
    });
    if (!readable) h.manager.setReporting(h.reviewer.id, false);
    await h.call(h.author, "finish_task", { summary: "Draft v2" });
    h.endTurn(h.author);
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);

    const text = h.session(replacement).sent.at(-1)!;
    expect(text).toContain("Summarize the solver limits");
    expect(text).toContain("Draft v2");
    expect(text).not.toContain("Draft v1");
    if (readable) {
      expect(text).toContain("Missing upper bound");
      expect(text).not.toContain("End of findings.");
      const page = JSON.parse(
        await h.call(replacement, "current_task", { report_id, offset: 4096 }),
      ) as { text: string };
      expect(page.text).toContain("End of findings.");
      h.manager.setReporting(h.reviewer.id, false);
    } else {
      expect(text).toContain(`Prior review report ${report_id} unavailable`);
      expect(text).not.toContain("Missing upper bound");
    }
    await expect(h.call(replacement, "current_task", { report_id })).rejects.toThrow(/unavailable/);
  },
);

it("identifies the exact submitted subset for isolated review without other board tasks", async () => {
  const h = await reviewSession();
  const objective_id = "solver/proof";
  await h.run("write_objective", { objective_id, title: "Solver", goal: "Background roadmap" });
  await h.run("write_item", {
    objective_id,
    action: "add",
    tasks: ["Derive a bound", "Land docs"],
  });
  const author = await h.assign("Start both", { objective_id, task_ids: ["t1", "t2"] });
  await h.call(author, "finish_task", { task_ids: ["t1"], summary: "Proof v1" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const prompt = h.session(h.reviewer).sent.at(-1)!;
  expect(prompt).toContain("solver/proof t1");
  expect(prompt).toContain("Derive a bound");
  expect(prompt).not.toMatch(/Land docs|Background roadmap/);
});
