import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { CodexSession } from "../../src/session/codex";
import {
  type Backend,
  SNAP_DIR,
  listFixtures,
  loadFixture,
  readRecording,
  recordingPath,
  replay,
  transcript,
} from "./harness";

// Every <backend>/<name>.ts is one recorded interaction. The fixture's own
// verify() states why it exists; the pinned transcript catches everything
// else. Wire convergence is exercised in broadcast.test.ts.
for (const backend of ["codex", "pi"] as Backend[]) {
  const names = listFixtures(backend);
  const fixtures = await Promise.all(names.map((n) => loadFixture(backend, n)));
  describe(backend, () => {
    it("replays every pinned transcript", () => {
      const pinned = fs
        .readdirSync(path.join(SNAP_DIR, backend))
        .filter((file) => file.endsWith(".snap.md"))
        .map((file) => file.slice(0, -".snap.md".length))
        .sort();
      expect(names).toEqual(pinned);
    });
    beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => vi.useRealTimers());
    names.forEach((name, i) => {
      const fixture = fixtures[i];
      it(`${name}: ${fixture.description}`, async () => {
        const file = recordingPath(backend, name);
        if (!fs.existsSync(file)) {
          throw new Error(
            backend === "pi"
              ? `Missing ${file}. Restore the recording or see service/tests/snap/PI-CAPTURE.md for available captures.`
              : `Missing ${file}. Run npm run capture -- codex ${name}`,
          );
        }
        const rec = readRecording(file);
        expect(rec.header).toMatchObject({ backend, fixture: name });
        expect(rec.header.description, "description in the recording header").toBe(
          fixture.description,
        );
        if (backend === "pi") {
          expect(rec.header.source).toMatch(/pi --mode rpc|pi-deterministic E2E/);
          expect(rec.header.model).not.toMatch(/synthetic/);
          expect(Number.isFinite(Date.parse(rec.header.recordedAt))).toBe(true);
        }
        const result = await replay(backend, rec, fixture);
        if (backend === "pi") expect(fixture.verify).toBeTypeOf("function");
        fixture.verify?.(result);
        await expect(
          transcript(result.messages, backend, rec.header.model === "pi-e2e/scenario"),
        ).toMatchFileSnapshot(path.join(SNAP_DIR, backend, `${name}.snap.md`));
      });
    });
  });
}

it("keeps the literal Windows image path and ignores a duplicated native completion", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const tape = readRecording(recordingPath("codex", "session-lifecycle"));
  const winPath = "C:\\captures\\one.png";
  tape.entries = tape.entries.flatMap<(typeof tape.entries)[number]>((e) => {
    if (!("frame" in e)) return [e];
    const frame = e.frame as {
      method?: string;
      params?: { item?: { type: string; path: string } };
    };
    if (frame.params?.item?.type !== "imageView") return [e];
    frame.params.item.path = winPath;
    return frame.method === "item/completed" ? [e, e] : [e];
  });
  const r = await replay("codex", tape, await loadFixture("codex", "session-lifecycle"));
  const viewUse = r.events.find((e) => e.kind === "tool_use" && e.toolName === "ViewImage");
  expect(viewUse).toBeDefined();
  const events = r.events.filter(
    (e) =>
      (e.kind === "tool_use" || e.kind === "tool_result") && e.toolUseId === viewUse!.toolUseId,
  );
  expect(events).toMatchObject([
    { kind: "tool_use", content: `**ViewImage** \`${winPath}\`` },
    { kind: "tool_result", content: "" },
  ]);
});

describe("native Codex background work", () => {
  it.each(["finish", "abort", "exit"])(
    "releases deploy after %s without a child command result",
    async (end) => {
      const tape = readRecording(recordingPath("codex", "session-lifecycle"));
      // Delay the recorded child finish until the root has settled. Lose just
      // the child's command result, keeping all root command completions.
      const finish: typeof tape.entries = [];
      let child: string | undefined;
      const close = tape.entries.at(-1)!;
      tape.entries = tape.entries
        .slice(
          0,
          tape.entries.findIndex((e) => "step" in e && e.step.op === "compact"),
        )
        .filter((e) => {
          if (!("frame" in e)) return true;
          const { method, params } = e.frame as {
            method?: string;
            params?: { threadId: string; item?: import("../../src/session/codex-rpc").ThreadItem };
          };
          const item = params?.item;
          if (item?.type === "subAgentActivity") {
            child = item.agentThreadId;
            if (item.kind === "completed") {
              finish.push(e);
              return false;
            }
          }
          return !(
            item?.type === "commandExecution" &&
            params?.threadId === child &&
            method === "item/completed"
          );
        });
      if (end === "finish") tape.entries.push(...finish);
      if (end === "exit") tape.entries.push(close);
      const result = await replay("codex", tape, await loadFixture("codex", "session-lifecycle"));
      const states = result.states;
      const session = result.sessions[0];
      if (end === "abort") {
        expect(session.isRunning).toBe(false);
        expect(session.runState).toBe("waiting");
        expect(session.deployBusy).toBe(true);
        expect(result.workspace.deployBusyReason).toBe("background_task");
        expect(session.backgroundTaskList).toEqual([
          {
            id: child,
            type: "local_agent",
            description: "check",
            since: expect.any(Number) as number,
            cancellable: false,
          },
        ]);
        const updates: unknown[] = [];
        session.on("backgroundTasks", () => updates.push(session.backgroundTaskList));
        session.abort();
        expect(updates).toEqual([[]]);
      }
      expect(states).toEqual(["working", "waiting", "idle"]);
      expect(session.backgroundTaskList).toEqual([]);
      expect(session.deployBusy).toBe(false);
      expect(result.workspace.deployBusyReason).toBeUndefined();
      expect(result.events.find((e) => e.kind === "subagent_done")?.subagent?.status).toBe(
        end === "finish" ? "completed" : "stopped",
      );
    },
  );

  it("releases an interrupted root command without waiting for its missing result", async () => {
    const tape = readRecording(recordingPath("codex", "interrupt"));
    tape.entries = tape.entries.slice(
      0,
      tape.entries.findIndex(
        (e) => "frame" in e && (e.frame as { method?: string }).method === "turn/completed",
      ) + 1,
    );
    const result = await replay("codex", tape, await loadFixture("codex", "interrupt"));
    const [session] = result.sessions;
    if (!(session instanceof CodexSession)) throw new Error("expected a Codex session");
    expect(session.deployBusy).toBe(false);
    expect(result.workspace.deployBusyReason).toBeUndefined();
    expect(session.canAutoRetire).toBe(true);
    await session.retireIdleProcess(new AbortController().signal);
    expect(session.backendLive).toBe(false);
  });
});
