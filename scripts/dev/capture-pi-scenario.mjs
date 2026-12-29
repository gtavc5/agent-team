// Run via npm run capture -- pi scenario (or scenario-widgets). No provider login or network call.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { parseJsonLine, readJsonl, writeJsonl } from "./capture-io.ts";
import { steerReceipt } from "../../service/tests/snap/pi-capture-contract.ts";
import { sanitizer } from "./capture-pi.ts";
import { REPO_ROOT } from "./script-paths.mjs";

const LAUNCH = "pi-e2e-launch:busy";
const WAKE_LAUNCH = "pi-e2e-launch:widgetwake";
const HOLD = "pi-e2e-hold-parent";
const INSPECT = "/subagents-inspect-rpc fixture-request";
const ASYNC_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";
const INSPECT_PREFIX = "PI_SUBAGENT_INSPECT_JSON:";
const SUBAGENT_SLOTS =
  "task-1 task-2 pi-e2e-child pi-e2e/scenario step workflow status jobs_changed running queued pending complete completed failed stopped pi-subagents.async-status-snapshot"
    .split(" ")
    .concat("[prompt redacted]");

function subagentSanitizer(launch) {
  const slots = new Map(SUBAGENT_SLOTS.map((v) => [v, v]));
  if (launch) {
    slots.set(launch.runId, "run-1");
    if (launch.asyncDir) slots.set(launch.asyncDir, "$async-dir");
  }
  return sanitizer(slots, { subagentScenario: true });
}

function stripResponseId(f) {
  if (f.type !== "response") return f;
  const raw = { ...f };
  delete raw.id; // Replay binds the in-flight request ID.
  return raw;
}

function createTape(snap, relPath, meta, clean = sanitizer()) {
  const entries = [];
  let i = 0,
    last = 0,
    t = 0;
  return {
    tick(at) {
      t = entries.length ? entries.at(-1).t + Math.max(0, at - last) : 0;
      last = at;
    },
    setTime(at, base) {
      t = at - base;
      last = at;
    },
    step(step) {
      entries.push({ t, step: { i: i++, ...step } });
    },
    sent(sent) {
      entries.push({ t, sent });
    },
    panel(panel) {
      entries.push({ t, panel: clean(panel) });
    },
    frame(f, overrides) {
      const cleaned = clean(stripResponseId(f));
      entries.push({ t, frame: overrides ? { ...cleaned, ...overrides } : cleaned });
    },
    raw(entry) {
      entries.push({ t, ...entry });
    },
    save(recordedAt = new Date(last).toISOString()) {
      const header = { backend: "pi", model: "pi-e2e/scenario", ...meta, recordedAt };
      writeJsonl(path.join(snap, relPath), [{ header }, ...entries]);
    },
  };
}

function detachedExcerpt(panel, clip, id) {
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

function moreExcerpts(sessions, snap, versions) {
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

  const launch = "pi-e2e-launch:foreground";
  const recover = "check retained notices";
  const crash = createTape(
    snap,
    "pi/crash-and-restore.jsonl",
    {
      fixture: "crash-and-restore",
      description:
        "A Pi crash closes open work and does not re-send an unaccepted prompt; the saved session resumes.",
      source: "pi-deterministic E2E excerpts; injected loss of acceptance, EOF and restart",
      ...versions,
    },
    subagentSanitizer(),
  );
  for (const prompt of ["pi-e2e-git-ready", launch, recover]) {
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
          crash.raw({ close: true });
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
  const panel = createTape(snap, "pi/panel-tools-roundtrip.jsonl", {
    fixture: "panel-tools-roundtrip",
    description: "Recorded Panel calls persist Notes, Board and Journal effects through panel RPC.",
    source: "three pi-deterministic E2E turn excerpts; real Panel handlers at tool anchors",
    ...versions,
  });
  for (const [prompt, tool, callId, expected] of [
    [
      "pi-e2e-lead-plan",
      "write_objective",
      "objective",
      { objective_id: "pi-e2e/suite", title: "Pi E2E", goal: "run scenario" },
    ],
    [
      "[From the project lead]\n\npi-e2e-worker-notes\n\n[Work Context · full]\nAssignment pi-e2e/suite t1 exercise Pi Worker\nGoal: run scenario",
      "write_note",
      "note",
      { slug: "design", content: "pi-e2e note body", expected_version: null },
    ],
    [
      "pi-e2e-finish",
      "finish_task",
      "report",
      { summary: "pi-e2e-worker-report", progress: "reviewed by scenario" },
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

const SCENARIO_EVENTS = new Set([
  "response",
  "agent_start",
  "agent_settled",
  "message_start",
  "message_end",
  "tool_execution_start",
  "tool_execution_end",
]);

function extractScenario(sessions, panel, snap, versions) {
  moreExcerpts(sessions, snap, versions);
  const lead = sessions.find((rows) =>
    rows.some((r) => r.sent?.message === "pi-e2e-launch:reconcile"),
  );
  if (!lead) throw new Error("No deterministic E2E RPC trace");
  const startup = lead
    .slice(
      0,
      lead.findIndex((r) => r.sent?.type === "prompt"),
    )
    .filter((r) => r.frame?.type === "response");
  const writeMessageExcerpt = (file, source, at, rows) =>
    writeJsonl(path.join(snap, `pi/messages/${file}`), [
      { header: { source, model: "pi-e2e/scenario", recordedAt: new Date(at).toISOString() } },
      ...rows,
    ]);
  const cleanBoot = sanitizer();
  writeMessageExcerpt(
    "startup.jsonl",
    "pi-deterministic E2E / startup RPC",
    startup[0].at,
    startup.map((r) => ({ frame: cleanBoot(r.frame) })),
  );
  const steer = lead.find(
    (r) => r.frame?.command === "steer" && r.frame.data?.disposition === "queued",
  );
  if (!steer || steer.frame.success !== true) throw new Error("Missing real steer receipt");
  writeMessageExcerpt("steer.jsonl", "pi-deterministic E2E / Pi RPC", steer.at, [
    { frame: steerReceipt(steer.frame) },
  ]);
  for (const [kind, prompt, description] of [
    [
      "foreground",
      "pi-e2e-launch:foreground",
      "Foreground child results reconstruct separate detail cards.",
    ],
    [
      "async",
      "pi-e2e-launch:reconcile",
      "A native async notify backfills both original child cards on wake-up.",
    ],
    [
      "busy",
      "pi-e2e-launch:journey",
      "A native wake joins the launch reply before the next parent turn.",
    ],
  ]) {
    const start = lead.findIndex((r) => r.sent?.message === prompt);
    const busy = kind === "busy";
    const held = busy
      ? lead.findIndex((r, i) => i > start && r.sent?.message === "pi-e2e-continue")
      : start;
    const end = lead.findIndex((r, i) => i > held && r.sent?.type === "prompt");
    if (start < 0 || held < 0 || end < 0) throw new Error("Incomplete scenario");
    const clip = lead.slice(start, end);
    const launch = clip.find(
      ({ frame }) => frame?.type === "tool_execution_end" && frame.toolName === "subagent",
    )?.frame.result.details;
    if (!launch?.runId || Boolean(launch.asyncDir) !== (kind !== "foreground"))
      throw new Error("Missing expected subagent launch");
    const run = launch.asyncDir ? detachedExcerpt(panel, clip, launch.runId) : undefined;
    if (busy && run.statuses.length < 2)
      throw new Error("Missing repeated running status replies for the busy journey");
    const wake = run?.wake;
    const sideband = busy ? [...run.statuses, run.completion] : [];
    const timeline = [...clip, ...sideband.map(({ at, ...p }) => ({ at, panel: p }))].sort(
      (a, b) => a.at - b.at,
    );
    const fixture = `pi-subagents-${kind}`;
    const tape = createTape(
      snap,
      `pi/${fixture}.jsonl`,
      {
        fixture,
        description,
        source: "pi-deterministic E2E / Pi RPC excerpt",
        ...versions,
      },
      subagentSanitizer(launch),
    );
    let waiting = false,
      waking = false,
      notified = false,
      settled = false;
    for (const { at, frame: f, sent, panel: p } of timeline) {
      tape.setTime(at, clip[0].at);
      if (p) {
        tape.panel(p);
        continue;
      }
      if (sent) {
        if (sent.type === "prompt") {
          const text = sent.message;
          if (text !== prompt && !(busy && text === "pi-e2e-continue"))
            throw new Error("Unexpected scenario prompt");
          tape.step({ op: "send", text });
          tape.sent({ type: "prompt", message: text });
        } else if (sent.type === "get_session_stats") tape.sent({ type: sent.type });
        continue;
      }
      if (
        !SCENARIO_EVENTS.has(f.type) ||
        (f.type === "response" && !["prompt", "get_session_stats"].includes(f.command)) ||
        (f.type.startsWith("tool_execution_") &&
          (f.toolName !== "subagent" || f.type === "tool_execution_update")) ||
        (f.type.startsWith("message_") &&
          (f.message?.role === "toolResult" || (f.message?.role === "custom" && !wake?.has(f))))
      )
        continue;
      if (waiting && f.type === "agent_start") waking = true;
      if (!busy && f.type === "message_start" && wake?.has(f)) {
        if (!waking || notified)
          throw new Error("Expected a separate native wake for the captured run");
        // Replay the observed Panel completion alongside the native wake. The E2E
        // mutes these deliveries to exercise its independent status recovery path.
        const { at: _, ...completion } = run.completion;
        tape.panel(completion);
      }
      tape.frame(f);
      if (run && !busy && !waiting && f.command === "get_session_stats") {
        const { at: _, ...status } = run.statuses.at(-1);
        tape.panel(status);
        tape.step({ op: "check", name: "waiting" });
        waiting = true;
      }
      if (f.type === "message_end" && wake?.has(f)) {
        tape.step({ op: "check", name: "notified" });
        notified = true;
      }
      if (f.type === "agent_settled" && notified) settled = true;
    }
    if (run && !settled) throw new Error("Incomplete detached subagent wake");
    const model = clip.find((r) => r.frame?.message?.role === "assistant").frame.message;
    if (model.provider !== "pi-e2e" || model.model !== "scenario")
      throw new Error("Not the offline E2E provider");
    tape.save(new Date(clip.at(-1).at).toISOString());
  }
}

// The v2 scenario uses a second run whose children stay gated until its parent is idle.
export function widgetClip(clip, runId, wakeStart) {
  const held = clip.findIndex((r) => r.sent?.message === HOLD);
  const parentEnd = clip.findIndex(
    ({ frame: f }, i) => i > held && f?.command === "get_session_stats",
  );
  const wakeBoundary =
    wakeStart === undefined
      ? parentEnd
      : clip.findIndex(({ frame: f }, i) => i > wakeStart && f?.type === "agent_settled");
  const notice = clip.findIndex(
    ({ frame: f }, i) =>
      i > wakeBoundary &&
      f?.type === "message_start" &&
      f.message?.customType === "subagent-notify" &&
      f.message.details?.runs?.some((r) => r.runId === runId),
  );
  const wake = clip.findLastIndex(({ frame: f }, i) => i < notice && f?.type === "agent_start");
  const end = clip.findIndex(({ frame: f }, i) => i > wake && f?.type === "agent_settled");
  if (
    held < 0 ||
    parentEnd < 0 ||
    wakeBoundary < parentEnd ||
    wake <= wakeBoundary ||
    end <= notice
  )
    throw new Error("Missing native wake or settlement");
  const native = clip.slice(wake, end + 1);
  if (clip[notice].frame.message.details.runs.length !== 1)
    throw new Error("Native wake contains unrelated run notices");
  if (native.some(({ frame: f }) => f?.type === "message_start" && f.message?.role === "user"))
    throw new Error("Native notice arrived in a user turn, not a separate wake");
  // Shutdown can preempt the wake's stats RPC. The recorded settlement is the boundary.
  return [
    ...clip.slice(0, parentEnd + 1),
    ...native.filter(({ sent, frame }) => !sent && frame?.type !== "response"),
  ];
}

// Keep only the gated run (the live widget also lists earlier scenario jobs).
// These payloads are JSON inside a widget line; sanitizing the outer RPC alone
// would either leak the nested data or destroy the protocol under test.
function extractScenarioWidgets(sessions, snap, versions) {
  const session = sessions.find((rows) => rows.some((r) => r.sent?.message === LAUNCH));
  if (!session) throw new Error("No gated parent RPC trace");
  const clip = session.slice(session.findIndex((r) => r.sent?.message === LAUNCH));
  const wakeStart = clip.findIndex((r) => r.sent?.message === WAKE_LAUNCH);
  const runAt = (index) =>
    clip
      .slice(index)
      .find(({ frame: f }) => f?.type === "tool_execution_end" && f.toolName === "subagent")?.frame
      .result.details.asyncId;
  const runId = runAt(0);
  const wakeId = wakeStart > 0 && runAt(wakeStart);
  if (!runId || !wakeId || runId === wakeId) throw new Error("Missing distinct gated run receipts");
  const slots = new Map([
    [runId, "fixture-run"],
    [wakeId, "fixture-wake-run"],
    ["task-1", "child-1"],
    ["task-2", "child-2"],
  ]);
  const clean = sanitizer(slots);
  const tape = createTape(
    snap,
    "pi/messages/subagents-widgets-v2.jsonl",
    {
      fixture: "subagents-widgets-v2",
      source:
        "Offline pi --mode rpc / installed pi-subagents; deterministic pi-e2e scenario, separate gated runs",
      ...versions,
    },
    clean,
  );
  const widgetStates = new Set();
  let parentBusy = false,
    inspectReply = false,
    inspectClear = false;
  const int = (v) => (Number.isSafeInteger(v) ? v : undefined);
  const validLabels = new Set([
    "workflow",
    "pi-e2e-child",
    "pi-e2e-child, pi-e2e-child",
    "task-1",
    "task-2",
  ]);
  function widgetNode(n) {
    const { id, kind, label, state, children, agent, model, activity } = n;
    if (
      !((id === runId && kind === "workflow") || (/^task-[12]$/.test(id) && kind === "step")) ||
      !validLabels.has(label) ||
      !["queued", "running", "complete"].includes(state) ||
      (agent !== undefined && agent !== "pi-e2e-child") ||
      (model !== undefined && model !== "pi-e2e/scenario")
    )
      throw new Error("Unreviewed widget node");
    return {
      id: slots.get(id),
      kind,
      label: slots.get(label) ?? label,
      state,
      startedAt: int(n.startedAt),
      updatedAt: int(n.updatedAt),
      endedAt: int(n.endedAt),
      activity: activity && {
        turnCount: int(activity.turnCount),
        lastActivityAt: int(activity.lastActivityAt),
      },
      agent,
      model,
      children: children?.map(widgetNode),
    };
  }
  for (const { at, sent, frame: f } of widgetClip(clip, wakeId, wakeStart)) {
    tape.setTime(at, clip[0].at);
    if (sent?.type === "prompt") {
      const { message } = sent;
      if (
        message !== LAUNCH &&
        message !== HOLD &&
        message !== `${INSPECT} ${runId} step:0 --lines 2`
      )
        throw new Error("Unexpected prompt in widget capture");
      tape.sent({ type: sent.type, message: message.replace(runId, "fixture-run") });
      continue;
    }
    if (sent?.type === "get_session_stats") tape.sent({ type: sent.type });
    if (!f) continue;
    if (f.type === "extension_ui_request" && f.method === "setWidget") {
      const { type, id, method, widgetKey, widgetLines, widgetPlacement } = f;
      const frame = { type, id: clean({ id }).id, method, widgetKey };
      if (widgetPlacement !== undefined) {
        if (!["aboveEditor", "belowEditor"].includes(widgetPlacement))
          throw new Error("Unknown widget placement");
        frame.widgetPlacement = widgetPlacement;
      }
      if (widgetKey === "subagent-async" && widgetLines?.[0]?.startsWith(ASYNC_PREFIX)) {
        const payload = parseJsonLine(widgetLines[0].slice(ASYNC_PREFIX.length));
        const run = payload.runs.find((r) => r.id === runId);
        if (!run || widgetStates.has(run.state)) continue;
        if (run.state === "complete" && !parentBusy)
          throw new Error("Parent was not busy at native completion");
        widgetStates.add(run.state);
        const { kind, version, generatedAt, caps, omitted } = payload;
        if (
          kind !== "pi-subagents.async-status-snapshot" ||
          version !== 1 ||
          !Number.isSafeInteger(generatedAt) ||
          Object.keys(caps).sort().join() !==
            "maxChildrenPerNode,maxDepth,maxRuns,maxSerializedBytes,maxStringLength" ||
          Object.values(caps).some((v) => !Number.isSafeInteger(v)) ||
          omitted.runs !== 0 ||
          omitted.children !== 0 ||
          omitted.byteLimitExceeded !== false
        )
          throw new Error("Unreviewed async snapshot envelope");
        frame.widgetLines = [
          ASYNC_PREFIX +
            JSON.stringify({
              kind,
              version,
              generatedAt,
              caps,
              omitted: { runs: 0, children: 0, byteLimitExceeded: false },
              runs: [widgetNode(run)],
            }),
        ];
      } else if (widgetKey === "subagent-inspect" && widgetLines?.[0]?.startsWith(INSPECT_PREFIX)) {
        const { kind, version, requestId, asyncId, childId, status, label, task, messages } =
          parseJsonLine(widgetLines[0].slice(INSPECT_PREFIX.length));
        if (
          kind !== "pi-subagents.inspect-reply" ||
          version !== 1 ||
          requestId !== "fixture-request" ||
          asyncId !== runId ||
          childId !== "step:0" ||
          status !== "running" ||
          label !== "task-1" ||
          typeof task !== "string" ||
          !Array.isArray(messages) ||
          messages.some((m) => m.role !== "user" || m.kind !== "text" || typeof m.text !== "string")
        )
          throw new Error("Unreviewed inspect reply");
        frame.widgetLines = [
          INSPECT_PREFIX +
            JSON.stringify({
              kind,
              version,
              requestId,
              asyncId: "fixture-run",
              childId,
              status,
              label: slots.get(label),
              task: clean({ text: task }).text,
              messages: messages.map(({ role, kind, text }) => ({
                role,
                kind,
                text: clean({ text }).text,
              })),
            }),
        ];
        inspectReply = true;
      } else if (widgetKey === "subagent-inspect" && widgetLines === undefined) inspectClear = true;
      else continue;
      tape.raw({ frame });
      continue;
    }
    if (f.type === "message_end" && f.message?.role === "user")
      parentBusy = f.message.content.some((c) => c.text === HOLD);
    if (f.type === "agent_settled") parentBusy = false;
    if (
      (f.type === "response" && ["prompt", "get_session_stats"].includes(f.command)) ||
      ["agent_start", "agent_end", "agent_settled"].includes(f.type) ||
      (f.type === "message_start" &&
        f.message.customType === "subagent-notify" &&
        f.message.details?.runs?.some((run) => run.runId === wakeId))
    ) {
      const raw = stripResponseId(f.type === "agent_end" ? { ...f } : f);
      if (f.type === "agent_end") delete raw.messages; // Only the lifecycle marker is needed.
      const frame = clean(raw);
      if (f.type === "response" && f.command === "prompt" && f.data?.disposition === "handled")
        frame.data.disposition = f.data.disposition;
      tape.raw({ frame });
    }
  }
  if (
    !["queued", "running", "complete"].every((state) => widgetStates.has(state)) ||
    !inspectReply ||
    !inspectClear
  )
    throw new Error("Incomplete native widget lifecycle");
  tape.save(new Date(clip[0].at).toISOString());
}

export async function captureScenario(snap, widgets = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-scenario-"));
  try {
    const tap = new URL("./pi-scenario-tap.mjs", import.meta.url);
    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "node_modules/vitest/vitest.mjs"),
        "run",
        "--config",
        "vitest.e2e.config.mjs",
        "tests/e2e/pi-deterministic.test.ts",
      ],
      {
        cwd: path.join(REPO_ROOT, "service"),
        env: {
          ...process.env,
          PI_CAPTURE_SCENARIO: dir,
          PI_CAPTURE_KIND: widgets ? "widgets" : "scenario",
          NODE_OPTIONS: `--import=${tap.href}`,
        },
        timeout: 210000,
        stdio: "inherit",
      },
    );
    const sessions = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => readJsonl(path.join(dir, name)));
    const { discoverLocalPiPackages } = await import("../../service/src/session/pi-agent-home.ts");
    const { piSubagentsRoot } = discoverLocalPiPackages();
    const cli = execFileSync(process.env.PI_BINARY ?? "pi", ["--version"], {
      encoding: "utf8",
    }).trim();
    const { version: piSubagents } = JSON.parse(
      fs.readFileSync(path.join(piSubagentsRoot, "package.json"), "utf8"),
    );
    if (![cli, piSubagents].every((version) => /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)))
      throw new Error("Unrecognized offline scenario version");
    const excerptDir = path.join(dir, "excerpts");
    fs.mkdirSync(path.join(excerptDir, "pi/messages"), { recursive: true });
    if (widgets) extractScenarioWidgets(sessions, excerptDir, { cli, piSubagents });
    else
      extractScenario(sessions, readJsonl(path.join(dir, "panel.ndjson")), excerptDir, {
        cli,
        piSubagents,
      });
    // Validate every excerpt before replacing any golden tape.
    fs.cpSync(excerptDir, snap, { recursive: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
