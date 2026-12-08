import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { yaatLayout } from "../../src/storage/layout";
import { PiRpcPlayer } from "./pi-rpc-player";
import { readLifecycle } from "../../src/session/lifecycle";
import { sessionStats } from "../../src/usage/session-stats";
import { syncPi } from "../../src/usage/sync";
import { loadFixture, readRecording, recordingPath, replay } from "./harness";
import { piFrame } from "./pi-wire";

it("joins a replayed Pi compaction and responseId-less inference with their imported native entries", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const dir = mkdtempSync(join(tmpdir(), "pi-stats-reconciliation-"));
  const query = { workspaceId: "ws", offset: 0, limit: 20 };
  const name = "compaction-and-retry";
  const rec = readRecording(recordingPath("pi", name));
  const line = (row: unknown) => JSON.stringify(row) + "\n";
  const { result } = piFrame("compaction_end") as { result?: Record<string, unknown> };
  const nativeTime = Date.parse(rec.header.recordedAt) + 60_000;
  const legacyTime = Date.parse(rec.header.recordedAt) - 60_000;
  let sessionFile: string | undefined;
  let nativeSession: string | undefined;
  let assistant: Record<string, unknown> | undefined;
  for (const entry of rec.entries) {
    if (!("frame" in entry)) continue;
    const frame = entry.frame as ReturnType<typeof piFrame>;
    if (frame.type === "message_end" && frame.message?.responseId) {
      // Pi uses the same message_end shape when the optional provider ID is absent.
      delete frame.message.responseId;
      assistant = frame.message;
    }
  }
  expect(assistant).toBeDefined();
  try {
    // The native writer appends before emitting compaction_end. Seed an older
    // compaction with identical contents: only the fresh entry may join the mark.
    // oxlint-disable-next-line typescript/unbound-method -- The wrapper calls with the actual player receiver.
    const play = PiRpcPlayer.prototype.play;
    vi.spyOn(PiRpcPlayer.prototype, "play").mockImplementation(function (this: PiRpcPlayer, frame) {
      if (frame.type === "compaction_start" || frame.type === "compaction_end") {
        const finished = frame.type === "compaction_end";
        appendFileSync(
          this.sessionFile,
          line({
            ...result,
            type: "compaction",
            id: finished ? "observed" : "legacy",
            parentId: finished ? "legacy" : "entry-1",
            timestamp: new Date(finished ? nativeTime : legacyTime).toISOString(),
          }),
        );
        if (finished) {
          nativeSession = (
            JSON.parse(readFileSync(this.sessionFile, "utf8").split("\n")[0]) as { id: string }
          ).id;
          const folder = yaatLayout(dir).piSessionDir("ws");
          mkdirSync(folder, { recursive: true });
          sessionFile = join(folder, `test_${nativeSession}.jsonl`);
          copyFileSync(this.sessionFile, sessionFile);
        }
      }
      play.call(this, frame);
    });
    await replay("pi", rec, await loadFixture("pi", name), undefined, undefined, dir);
    const live = sessionStats(dir, query).turns.flatMap((turn) => turn.steps);
    expect(live.find((step) => step.trigger === "retry")).toMatchObject({ promptTokens: 1531 });
    expect(sessionFile).toBeDefined();
    appendFileSync(
      sessionFile!,
      line({ type: "message", id: "reply", parentId: "observed", message: assistant }),
    );
    expect(syncPi(dir)).toBe(0);
    const page = sessionStats(dir, query);
    const unplaced = page.turns.find((turn) => turn.trigger === "Unattributed history");
    expect(unplaced?.steps).toEqual([
      { stepId: "legacy", kind: "compaction", compaction: legacyTime },
    ]);
    const steps = page.turns.filter((turn) => turn !== unplaced).flatMap((turn) => turn.steps);
    const observedAt = live.find((step) => step.kind === "compaction")?.compaction;
    expect(observedAt).toBeLessThan(nativeTime);
    const compactions = steps.filter((step) => step.kind === "compaction");
    expect(compactions).toEqual([
      expect.objectContaining({
        compaction: nativeTime,
        compactionObservedAt: observedAt,
      }),
    ]);
    expect(steps.find((step) => step.trigger === "retry")).toMatchObject({
      boundary: "compaction",
      inferenceId: JSON.stringify(["entry", nativeSession, "reply"]),
      promptTokens: 1531,
    });
    // If the same complete message appears at another native ID, there is no exact one-to-one join.
    appendFileSync(
      sessionFile!,
      line({ type: "message", id: "ambiguous", parentId: "reply", message: assistant }),
    );
    expect(syncPi(dir)).toBe(0);
    const ambiguous = sessionStats(dir, query).turns;
    expect(
      ambiguous.flatMap((turn) => turn.steps).find((step) => step.trigger === "retry")?.inferenceId,
    ).toBeUndefined();
    expect(
      ambiguous
        .find((turn) => turn.trigger === "Unattributed history")
        ?.steps.filter((step) => step.kind === "model"),
    ).toHaveLength(2);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["busy rejection", false, true],
  ["handled command", true, false],
] as const)(
  "attributes unsolicited Pi activity to auto after a %s",
  async (_, handled, modelBeforeReply) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-stats-wakeup-"));
    try {
      const name = "compaction-and-retry";
      const source = readRecording(recordingPath("pi", name));
      const base = await loadFixture("pi", name);
      const start = { t: 1, frame: piFrame("agent_start") };
      const model = {
        t: modelBeforeReply ? 1 : 3,
        frame: piFrame("message_start", { role: "assistant" }),
      };
      // Reorder captured frames to simulate an unsolicited wakeup while prompt is in flight.
      // Leave it running so a retryable rejection cannot also dispatch the waiting input.
      const reply = {
        t: 2,
        frame: {
          ...piFrame("response", { command: "prompt" }),
          success: handled,
          ...(handled
            ? { data: { disposition: "handled" } }
            : { error: "Pi is already processing a turn" }),
        },
      };
      await replay(
        "pi",
        {
          ...source,
          entries: [
            ...source.entries.slice(0, 2),
            start,
            ...(modelBeforeReply ? [model, reply] : [reply, model]),
          ],
        },
        { ...base, steps: base.steps.slice(0, 1) },
        undefined,
        undefined,
        dir,
      );
      expect(readLifecycle(dir, "ws")).toEqual([
        expect.objectContaining({ kind: "model", marker: "stepStart", trigger: "auto" }),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
