import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MemoryJobSummary, MemoryWsEvent } from "../../shared/memory";
import { CardsTab } from "../src/memory/CardsTab";
import { ChannelBSection } from "../src/memory/ChannelBSection";
import { SleepSection } from "../src/memory/SleepSection";

let notify: (event: MemoryWsEvent) => void;
const client = {
  subscribeMemoryEvents(listener: typeof notify) {
    notify = listener;
    return () => {};
  },
};
vi.mock("../src/state/serverContext", () => ({ useServerClient: () => client }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function routes(handlers: Record<string, (body: unknown) => unknown>) {
  const requests = vi.fn((key: string, body: unknown) => handlers[key]?.(body));
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url.replace("/api/memory/", "")}`;
    const result = requests(
      key,
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    );
    if (result === undefined) throw new Error(`Unexpected ${key}`);
    return Promise.resolve(
      typeof result === "string" ? new Response(result) : Response.json(result),
    );
  });
  return requests;
}
function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}
const endpoint = { mode: "offline", model: "", baseUrl: "", hasApiKey: false, apiKeyEnv: "" };
const job: MemoryJobSummary = {
  id: "job/1",
  kind: "sleep",
  status: "running",
  total: 8,
  processed: 0,
  failed: 0,
  startedAt: 1,
  updatedAt: 1,
  finishedAt: null,
  detail: { stage: "scanning" },
  error: null,
};
const summary = {
  jobId: "old",
  startedAt: 1,
  status: "completed",
  canUndo: true,
  factsSuperseded: 1,
  behaviorCardsCreated: 1,
  conflictsQueued: 1,
  factDiffs: [
    {
      supersededId: "a",
      supersededTitle: "Old host",
      supersededContent: "linux",
      winnerTitle: "New host",
      winnerContent: "macOS",
      reason: "Newer date",
    },
  ],
  behaviorMerges: [
    {
      synthesizedId: "merged",
      title: "Review policy",
      sourceCardIds: ["a", "b"],
      content: "Review before merge",
    },
  ],
};
const proposal = {
  id: "p/1",
  protectedCardTitle: "Protected host",
  protectedCardContent: "Local",
  proposedTitle: "Remote host",
  proposedContent: "Cloud",
  reason: "Location changed",
};
const sleep = {
  settings: {
    enabled: true,
    cadenceHours: 24,
    behaviorCosineThreshold: 0.78,
    maxClusterSize: 20,
    synthesizer: endpoint,
  },
  activeJob: null,
  pendingConflicts: [],
  resolvedConflicts: [],
  history: [],
};
it("previews Sleep changes without writes, runs and follows live stages", async () => {
  const requests = routes({
    "GET sleep/status": () => sleep,
    "POST sleep/dry-run": () => summary,
    "POST sleep/run": () => ({ job }),
  });
  render(<SleepSection />);
  await screen.findByText("Scheduled");
  expect(screen.getByRole<HTMLInputElement>("switch").checked).toBe(true);
  expect(screen.getByDisplayValue("24h")).toBeTruthy();
  click("Dry-run");
  await screen.findByText("Zero writes");
  for (const label of ["Old host", "New host", "Review policy", "Review before merge"])
    expect(screen.getByText(label)).toBeTruthy();
  expect(requests).not.toHaveBeenCalledWith("POST sleep/run", expect.anything());
  click("Run now");
  await screen.findByText("Scanning");
  act(() =>
    notify({
      kind: "job_progress",
      job: { ...job, detail: { stage: "behavior_clustering" }, processed: 3, updatedAt: 2 },
    }),
  );
  expect(screen.getByText("Behavior Clustering")).toBeTruthy();
  expect(screen.getByText("3 / 8")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
});
it.each([
  ["Accept", "accept"],
  ["Keep both", "keep_both"],
  ["Reject", "reject"],
])("resolves protected cards with %s and undoes the resolution", async (label, action) => {
  let resolved = false;
  const requests = routes({
    "GET sleep/status": () => ({
      ...sleep,
      pendingConflicts: resolved ? [] : [proposal],
      resolvedConflicts: resolved
        ? [{ ...proposal, status: "accepted", canUndoResolution: true }]
        : [],
    }),
    "POST sleep/conflicts/p%2F1/resolve": () => {
      resolved = true;
      return { proposal };
    },
    "POST sleep/conflicts/p%2F1/undo": () => {
      resolved = false;
      return { proposal };
    },
  });
  render(<SleepSection />);
  await screen.findByText("Current (Protected)");
  expect(screen.getByText("Remote host")).toBeTruthy();
  click(label);
  await screen.findByText("Recently resolved");
  expect(requests).toHaveBeenCalledWith("POST sleep/conflicts/p%2F1/resolve", { action });
  click("Recently resolved");
  click("Undo");
  await screen.findByText("Reject");
  expect(resolved).toBe(false);
});
it("expands historical fact diffs and undoes a run", async () => {
  let undone = false;
  routes({
    "GET sleep/status": () => ({
      ...sleep,
      history: [{ ...summary, undoneAt: undone ? 3 : null, canUndo: !undone }],
    }),
    "POST sleep/runs/old/undo": () => {
      undone = true;
      return { summary };
    },
  });
  render(<SleepSection />);
  await screen.findByText("Run history");
  click("Fact diffs and behavior merges");
  expect(screen.getByText("Active winner")).toBeTruthy();
  click("Undo");
  await screen.findByText("Undone");
  expect(screen.queryByText("Undo")).toBeNull();
});
const channelStatus = { settings: { distiller: endpoint }, activeJob: null, recentJobs: [] };
it("selects all adapters, scans read-only, then pauses, resumes and cancels distillation", async () => {
  const running = {
    ...job,
    kind: "channel_b",
    detail: { duplicateChunks: 3, filteredNoiseCount: 4 },
  };
  const requests = routes({
    "GET channel-b/status": () => channelStatus,
    "POST channel-b/dry-run": () => ({
      filesScanned: 1,
      sessionsFound: 2,
      filteredNoiseCount: 4,
      filteredReasons: { tool_result: 4 },
      duplicateChunks: 3,
      newChunks: 6,
      estimatedCards: 5,
      warnings: [],
      sample: [{ previewText: "Please use tabs", sourceRef: "chat.md" }],
    }),
    "POST channel-b/run": () => ({ job: running }),
    "POST channel-b/jobs/job%2F1/pause": () => ({ job: { ...running, status: "paused" } }),
    "POST channel-b/jobs/job%2F1/resume": () => ({ job: running }),
    "POST jobs/job%2F1/cancel": () => ({ job: { ...running, status: "cancelled", finishedAt: 2 } }),
  });
  render(<ChannelBSection />);
  await screen.findByText("Distiller endpoint");
  for (const name of ["YAAT", "Pi JSONL", "Codex", "Claude Code", "Alma", "Markdown"]) {
    click(name);
    expect(screen.getByRole("button", { name }).getAttribute("aria-pressed")).toBe("true");
  }
  fireEvent.change(screen.getByLabelText("Transcript folder or file path"), {
    target: { value: "/logs" },
  });
  click("Scan (Dry-run)");
  await screen.findByText("Tool Result: 4");
  expect(screen.getByText("Duplicate chunks").parentElement?.textContent).toContain("3");
  expect(screen.getByText("Please use tabs")).toBeTruthy();
  click("Distill");
  await screen.findByText("Pause");
  expect(requests).toHaveBeenCalledWith("POST channel-b/run", {
    sourceType: "markdown",
    sourcePath: "/logs",
  });
  expect(screen.getByText("Duplicates: 3")).toBeTruthy();
  click("Pause");
  await screen.findByText("Paused");
  click("Resume");
  await screen.findByText("Pause");
  click("Cancel");
  await screen.findByText("Distill");
  expect(requests).toHaveBeenCalledWith("POST jobs/job%2F1/cancel", undefined);
});
it("refreshes cards once on live Channel B completion", async () => {
  const activeJob = { ...job, kind: "channel_b" as const };
  routes({ "GET channel-b/status": () => ({ ...channelStatus, activeJob }) });
  const completed = vi.fn();
  render(<ChannelBSection onCompleted={completed} />);
  await screen.findByText("Pause");
  const finish = () =>
    notify({
      kind: "job_progress",
      job: { ...activeJob, status: "completed", finishedAt: 3, updatedAt: 3 },
    });
  act(() => {
    finish();
    finish();
  });
  expect(completed).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Pause")).toBeNull();
});
it("opens inactive cards from Cards, restores an archive and downloads both export scopes", async () => {
  const onRestored = vi.fn();
  const download = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    download(this.download);
  });
  const objectUrl = vi.fn(() => "blob:memories");
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = objectUrl;
      static revokeObjectURL = vi.fn();
    },
  );
  const archived = {
    id: "a/b",
    status: "archived",
    updatedAt: 1,
    title: "Older note",
    content: "Long ago",
  };
  const requests = routes({
    "GET cards?status=active&limit=40&offset=0": () => ({ cards: [], total: 0 }),
    "GET cards?status=archived&limit=20&offset=0": () => ({ cards: [archived], total: 1 }),
    "GET cards?status=superseded&limit=20&offset=0": () => ({
      cards: [
        { ...archived, id: "s", title: "Expired", status: "superseded", supersededBy: "winner" },
      ],
      total: 1,
    }),
    "POST cards/a%2Fb/restore": () => ({ ...archived, status: "active" }),
    "GET export?format=jsonl&status=all": () => '{"id":"a/b"}\n',
    "GET export?format=jsonl&status=active": () => '{"id":"winner"}\n',
  });
  render(<CardsTab refreshVersion={0} onDataChanged={onRestored} />);
  click("Archive");
  await screen.findByText("Superseded by winner");
  const article = screen.getByText("Older note").closest("article")!;
  fireEvent.click(within(article).getByRole("button", { name: "Restore" }));
  await waitFor(() => expect(onRestored).toHaveBeenCalledOnce());
  expect(screen.queryByText("Older note")).toBeNull();
  click("Export all JSONL");
  await waitFor(() =>
    expect(download).toHaveBeenCalledWith(
      expect.stringMatching(/^yaat-memories-\d{4}-\d\d-\d\d\.jsonl$/),
    ),
  );
  click("Export");
  await waitFor(() => expect(objectUrl).toHaveBeenCalledTimes(2));
  expect(requests).toHaveBeenCalledWith("GET export?format=jsonl&status=active", undefined);
});

it("saves a synthesizer independently of the schedule and clears the draft key", async () => {
  const requests = routes({
    "GET sleep/status": () => sleep,
    "PATCH settings": () => ({ settings: { sleep: sleep.settings } }),
  });
  render(<SleepSection />);
  await screen.findByText("Scheduled");
  click("Advanced");
  fireEvent.change(screen.getByLabelText("Synthesizer"), {
    target: { value: "openai-compatible" },
  });
  const key = screen.getByLabelText<HTMLInputElement>("API key");
  fireEvent.change(key, { target: { value: "draft" } });
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://local.example/v1" },
  });
  expect(key.value).toBe("");
  fireEvent.change(screen.getByLabelText("Model"), { target: { value: "demo" } });
  fireEvent.change(key, { target: { value: "new-key" } });
  click("Save settings");
  await screen.findByText("Settings saved");
  expect(requests).toHaveBeenCalledWith("PATCH settings", {
    sleep: {
      behaviorCosineThreshold: 0.78,
      maxClusterSize: 20,
      synthesizer: {
        mode: "openai-compatible",
        model: "demo",
        baseUrl: "https://local.example/v1",
        apiKey: "new-key",
      },
    },
  });
  expect(screen.queryByDisplayValue("new-key")).toBeNull();
});
