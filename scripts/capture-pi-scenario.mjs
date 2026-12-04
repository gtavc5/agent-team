// Run via npm run capture -- pi scenario. No provider login or network call.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readJsonl, writeJsonl } from "./capture-io.ts";
import { steerReceipt } from "../service/tests/snap/pi-capture-contract.ts";
import { detachedExcerpt, moreExcerpts, subagentSanitizer } from "./pi-scenario-excerpts.mjs";
import { sanitizer } from "./capture-pi.ts";
import { extractScenarioWidgets } from "./pi-scenario-widgets.mjs";
import { discoverLocalPiPackages } from "../service/src/session/pi-agent-home.ts";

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
  const cleanBoot = sanitizer();
  writeJsonl(path.join(snap, "pi/messages/startup.jsonl"), [
    {
      header: {
        source: "pi-deterministic E2E / startup RPC",
        model: "pi-e2e/scenario",
        recordedAt: new Date(startup[0].at).toISOString(),
      },
    },
    ...startup.map((r) => ({ frame: cleanBoot(r.frame) })),
  ]);
  const steer = lead.find(
    (r) => r.frame?.command === "steer" && r.frame.data?.disposition === "queued",
  );
  if (!steer || steer.frame.success !== true) throw new Error("Missing real steer receipt");
  writeJsonl(path.join(snap, "pi/messages/steer.jsonl"), [
    {
      header: {
        source: "pi-deterministic E2E / Pi RPC",
        model: "pi-e2e/scenario",
        recordedAt: new Date(steer.at).toISOString(),
      },
    },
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
    const entries = [];
    const launch = clip.find(
      ({ frame }) => frame?.type === "tool_execution_end" && frame.toolName === "subagent",
    )?.frame.result.details;
    if (!launch?.runId || Boolean(launch.asyncDir) !== (kind !== "foreground"))
      throw new Error("Missing expected subagent launch");
    const clean = subagentSanitizer(launch);
    const run = launch.asyncDir ? detachedExcerpt(panel, clip, launch.runId) : undefined;
    if (busy && run.statuses.length < 2)
      throw new Error("Missing repeated running status replies for the busy journey");
    const wake = run?.wake;
    const sideband = busy ? [...run.statuses, run.completion] : [];
    const timeline = [...clip, ...sideband.map(({ at, ...panel }) => ({ at, panel }))].sort(
      (a, b) => a.at - b.at,
    );
    let step = 0;
    let waiting = false,
      waking = false,
      notified = false,
      settled = false;
    for (const { at, frame: f, sent, panel } of timeline) {
      const t = at - clip[0].at;
      const add = (e) => entries.push({ t, ...e });
      if (panel) {
        add({ panel: clean(panel) });
        continue;
      }
      if (sent) {
        if (sent.type === "prompt") {
          const text = sent.message;
          if (text !== prompt && !(busy && text === "pi-e2e-continue"))
            throw new Error("Unexpected scenario prompt");
          add({ step: { op: "send", text, i: step++ } });
          add({ sent: { type: "prompt", message: text } });
        } else if (sent.type === "get_session_stats") add({ sent: { type: sent.type } });
        continue;
      }
      if (f.type === "response" && !["prompt", "get_session_stats"].includes(f.command)) continue;
      if (
        f.type.startsWith("tool_execution_") &&
        (f.toolName !== "subagent" || f.type === "tool_execution_update")
      )
        continue;
      if (
        f.type.startsWith("message_") &&
        (f.message?.role === "toolResult" || (f.message?.role === "custom" && !wake?.has(f)))
      )
        continue;
      if (
        ![
          "response",
          "agent_start",
          "agent_settled",
          "message_start",
          "message_end",
          "tool_execution_start",
          "tool_execution_end",
        ].includes(f.type)
      )
        continue;
      if (waiting && f.type === "agent_start") waking = true;
      if (!busy && f.type === "message_start" && wake?.has(f)) {
        if (!waking || notified)
          throw new Error("Expected a separate native wake for the captured run");
        // Replay the observed Panel completion alongside the native wake. The E2E
        // mutes these deliveries to exercise its independent status recovery path.
        const { at: _, ...completion } = run.completion;
        add({ panel: clean(completion) });
      }
      const raw = { ...f };
      if (f.type === "response") delete raw.id; // Replay binds the in-flight request ID.
      add({ frame: clean(raw) });
      if (run && !busy && !waiting && f.command === "get_session_stats") {
        const { at: _, ...status } = run.statuses.at(-1);
        add({ panel: clean(status) });
        add({ step: { op: "check", name: "waiting", i: step++ } });
        waiting = true;
      }
      if (f.type === "message_end" && wake?.has(f)) {
        add({ step: { op: "check", name: "notified", i: step++ } });
        notified = true;
      }
      if (f.type === "agent_settled" && notified) settled = true;
    }
    if (run && !settled) throw new Error("Incomplete detached subagent wake");
    const model = clip.find((r) => r.frame?.message?.role === "assistant").frame.message;
    if (model.provider !== "pi-e2e" || model.model !== "scenario")
      throw new Error("Not the offline E2E provider");
    const fixture = "pi-subagents-" + kind;
    const header = {
      backend: "pi",
      fixture,
      description,
      source: "pi-deterministic E2E / Pi RPC excerpt",
      model: "pi-e2e/scenario",
      ...versions,
      recordedAt: new Date(clip.at(-1).at).toISOString(),
    };
    writeJsonl(path.join(snap, "pi", `${fixture}.jsonl`), [{ header }, ...entries]);
  }
}
export function captureScenario(snap, widgets = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-scenario-"));
  try {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const tap = new URL("./pi-scenario-tap.mjs", import.meta.url);
    execFileSync(
      process.execPath,
      [
        path.join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        "--config",
        "vitest.e2e.config.mjs",
        "tests/e2e/pi-deterministic.test.ts",
      ],
      {
        cwd: path.join(root, "service"),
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
