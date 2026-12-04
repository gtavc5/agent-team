// Compose only observed scenario frames. Replay markers are not wire data.
import { writeJsonl } from "./capture-io.ts";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sanitizer } from "./capture-pi.ts";

export function subagentSanitizer(launch) {
  const slots = new Map([
    ...[
      "task-1",
      "task-2",
      "pi-e2e-child",
      "pi-e2e/scenario",
      "[prompt redacted]",
      "step",
      "workflow",
      "status",
      "jobs_changed",
      "running",
      "queued",
      "pending",
      "complete",
      "completed",
      "failed",
      "stopped",
      "pi-subagents.async-status-snapshot",
    ].map((value) => [value, value]),
  ]);
  if (launch) {
    slots.set(launch.runId, "run-1");
    if (launch.asyncDir) slots.set(launch.asyncDir, "$async-dir");
  }
  return sanitizer(slots, { subagentScenario: true });
}

export function detachedExcerpt(panel, clip, id) {
  const finished = panel.findIndex((row) => row.completion?.runId === id);
  const completion = panel[finished];
  const childKeys = (children, key) =>
    children
      ?.map((child) => child[key])
      .sort()
      .join(" ");
  const keys = childKeys(completion?.completion.results, "workflowKey");
  const statuses = panel
    .slice(0, finished)
    .filter(({ result }) =>
      result?.asyncSnapshot?.runs?.some(
        (run) => run.id === id && childKeys(run.children, "id") === keys,
      ),
    );
  const notices = clip.flatMap(({ frame }) => {
    if (
      !["message_start", "message_end"].includes(frame?.type) ||
      frame.message?.customType !== "subagent-notify"
    )
      return [];
    const run = frame.message.details?.runs?.find(({ runId }) => runId === id);
    return run ? [[frame, run]] : [];
  });
  const launched = new Map(
    notices[0]?.[1].childRuns?.map(({ workflowKey, runId }) => [workflowKey, runId]),
  );
  if (
    !keys ||
    !statuses.length ||
    notices.map(([frame]) => frame.type).join(" ") !== "message_start message_end" ||
    completion.completion.results.some(({ workflowKey }) => !launched.has(workflowKey)) ||
    notices.some(([, { childRuns = [], childOutputs = [] }]) =>
      [...childRuns, ...childOutputs].some(
        ({ workflowKey, runId }) =>
          !launched.has(workflowKey) || (runId && launched.get(workflowKey) !== runId),
      ),
    )
  )
    throw new Error("Missing matching Panel and native wake records");
  return {
    completion,
    statuses: statuses.map(({ at, kind, result: { asyncSnapshot } }) => ({
      at,
      kind,
      result: {
        asyncSnapshot: {
          ...asyncSnapshot,
          runs: asyncSnapshot.runs.filter((run) => run.id === id),
        },
      },
    })),
    wake: new Set(notices.map(([frame]) => frame)),
  };
}

export function moreExcerpts(sessions, snap, versions) {
  function turn(prompt) {
    const s = sessions.find((rows) =>
      rows.some((r) => r.sent?.type === "prompt" && r.sent.message === prompt),
    );
    if (!s) throw new Error(`Missing E2E prompt: ${prompt}`);
    const start = s.findIndex((r) => r.sent?.type === "prompt" && r.sent.message === prompt);
    const end = s.findIndex((r, i) => i > start && r.frame?.command === "get_session_stats");
    if (end < 0) throw new Error(`Missing end-of-turn stats: ${prompt}`);
    const clip = s.slice(start, end + 1);
    if (
      !clip.some(
        ({ frame }) =>
          frame?.type === "response" &&
          frame.command === "prompt" &&
          frame.id === s[start].sent.id &&
          frame.success === true,
      )
    )
      throw new Error(`Missing accepted E2E prompt: ${prompt}`);
    return clip;
  }
  function tape(fixture, description, source, clean = sanitizer()) {
    const entries = [];
    let i = 0,
      last,
      t;
    return {
      tick(at) {
        t = entries.length ? entries.at(-1).t + Math.max(0, at - last) : 0;
        last = at;
      },
      step(step) {
        entries.push({ t, step: { i: i++, ...step } });
      },
      sent(sent) {
        entries.push({ t, sent });
      },
      frame(f, overrides = {}) {
        const raw = { ...f };
        if (f.type === "response") delete raw.id;
        entries.push({ t, frame: { ...clean(raw), ...overrides } });
      },
      crash() {
        entries.push({ t, close: true });
      },
      save() {
        const header = {
          backend: "pi",
          fixture,
          description,
          source,
          model: "pi-e2e/scenario",
          ...versions,
          recordedAt: new Date(last).toISOString(),
        };
        writeJsonl(path.join(snap, "pi", `${fixture}.jsonl`), [{ header }, ...entries]);
      },
    };
  }
  const ready = "pi-e2e-git-ready",
    launch = "pi-e2e-launch:foreground",
    recover = "check retained notices";
  const crash = tape(
    "crash-and-restore",
    "A Pi crash closes open work and does not re-send an unaccepted prompt; the saved session resumes.",
    "pi-deterministic E2E excerpts; injected loss of acceptance, EOF and restart",
    subagentSanitizer(),
  );
  for (const prompt of [ready, launch, recover]) {
    const clip = turn(prompt);
    const inner = clip.findIndex(
      ({ frame }) => frame?.type === "tool_execution_start" && frame.toolName === "subagent_launch",
    );
    const result = clip.find(
      ({ frame }) => frame?.type === "tool_execution_end" && frame.toolName === "subagent",
    )?.frame.result.details;
    const progress = clip.findIndex(({ frame }) => {
      const children = frame?.partialResult?.details?.workflowChildren?.children;
      return (
        frame?.type === "tool_execution_update" &&
        frame.toolName === "subagent" &&
        children?.length === result?.results?.length &&
        children?.[0]?.activity?.lastActivityAt != null
      );
    });
    if (prompt === launch && (inner < 0 || progress < 0))
      throw new Error("Missing open subagent tools or sibling progress at crash");
    const cutoff = prompt === launch ? Math.max(inner, progress) : clip.length - 1;
    for (const [index, { at, frame: f, sent }] of clip.slice(0, cutoff + 1).entries()) {
      crash.tick(at);
      if (sent?.type === "prompt") {
        crash.step({ op: "send", text: prompt });
        crash.sent({ type: "prompt", message: prompt });
        continue;
      }
      if (prompt === launch) {
        // Withhold prompt acceptance, user echo and the inner tool result.
        // The observed sibling progress precedes the injected exit.
        if (
          f?.type === "agent_start" ||
          (f?.type === "tool_execution_start" && (f.toolName === "subagent" || index === inner)) ||
          index === progress
        )
          crash.frame(f);
        if (index === cutoff) {
          crash.step({ op: "check", name: "beforeCrash" });
          crash.crash();
          crash.step({ op: "check", name: "afterCrash" });
          break;
        }
      } else if (sent?.type === "get_session_stats") crash.sent({ type: sent.type });
      else if (
        f &&
        (f.type !== "response" || ["prompt", "get_session_stats"].includes(f.command))
      ) {
        crash.frame(f);
        if (prompt === recover && f.type === "message_end" && f.message.role === "user")
          crash.step({ op: "check", name: "restored" });
      }
    }
  }
  crash.save();
  // Select one real call from each turn. The replay runs its actual handler
  // against a fresh Project; no captured filesystem or journal is installed.
  const panel = tape(
    "panel-tools-roundtrip",
    "Recorded Panel calls persist Notes, Board and Journal effects through panel RPC.",
    "three pi-deterministic E2E turn excerpts; real Panel handlers at tool anchors",
  );
  for (const [prompt, tool, callId, expected] of [
    [
      "pi-e2e-lead-plan",
      "write_objective",
      "objective",
      { id: "pi-e2e/suite", title: "Pi E2E", goal: "run scenario" },
    ],
    [
      "[From the project lead]\n\npi-e2e-worker-notes",
      "write_note",
      "note",
      { slug: "design", content: "pi-e2e note body", expected_version: null },
    ],
    [
      "pi-e2e-finish",
      "finish_task",
      "report",
      { summary: "pi-e2e-worker-report", context: "reviewed by scenario" },
    ],
  ]) {
    let called = false;
    for (const { at, frame: f, sent } of turn(prompt)) {
      panel.tick(at);
      if (sent?.type === "prompt") {
        panel.step({ op: "send", text: prompt });
        panel.sent({ type: "prompt", message: prompt });
      } else if (sent?.type === "get_session_stats") panel.sent({ type: sent.type });
      else if (f?.type === "tool_execution_start" && f.toolName === tool && !called) {
        if (!isDeepStrictEqual(expected, f.args)) throw new Error("Unreviewed panel arguments");
        panel.frame(f, { toolName: tool, toolCallId: callId, args: expected });
        panel.step({ op: "panelCall", callId });
        called = true;
      } else if (
        f &&
        (f.type === "response" ||
          ["agent_start", "agent_settled"].includes(f.type) ||
          (f.type === "message_end" &&
            (f.message.role === "user" || f.message.stopReason === "stop")))
      )
        panel.frame(f);
    }
    if (!called) throw new Error("No matching Panel call");
  }
  panel.save();
}
