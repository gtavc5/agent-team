import assert from "node:assert/strict";
import { on } from "node:events";
import type { PiRpcClient } from "../../../service/src/session/pi-rpc";
import type { PiSession } from "../../../service/src/session/pi";

const prefix = "PI_SUBAGENT_ASYNC_JSON:";

type WidgetFrame = {
  type: string;
  widgetLines?: string[];
  message?: { customType?: string; details?: { runs?: { runId: string }[] } };
};

export async function prepareScenarioWidgets(
  captureKind: string | undefined,
  session: PiSession,
  taskId: string,
  mode: string,
) {
  if (captureKind !== "widgets") return;
  const { engine } = session as unknown as { engine?: { rpc: PiRpcClient } };
  assert(engine, "Expected a running Pi process");
  const runId = decodeURIComponent(taskId.slice("pi:".length).split("/")[0]);
  if (mode === "busy") {
    const reply = await engine.rpc.input(
      "prompt",
      `/subagents-inspect-rpc fixture-request ${runId} step:0 --lines 2`,
    );
    assert.deepEqual(reply, { disposition: "handled" });
  }

  // Subscribe before releasing the children. Panel's jobs bridge can report
  // idle before the extension sends its batched native completion notice.
  const events = on(engine.rpc, "event", { signal: AbortSignal.timeout(20_000) });
  return {
    async complete() {
      for (;;) {
        const next = await events.next();
        assert(!next.done, "Missing native completion widget");
        const [frame] = next.value as [WidgetFrame];
        const line = frame.widgetLines?.[0];
        if (frame.type !== "extension_ui_request" || !line?.startsWith(prefix)) continue;
        const { runs } = JSON.parse(line.slice(prefix.length)) as {
          runs: { id: string; state: string }[];
        };
        if (runs.some((run) => run.id === runId && run.state === "complete")) return;
      }
    },
    async settled() {
      let notified = false;
      for await (const [frame] of events as AsyncIterableIterator<[WidgetFrame]>) {
        if (notified && frame.type === "agent_settled") return;
        if (
          frame.type === "message_start" &&
          frame.message?.customType === "subagent-notify" &&
          frame.message.details?.runs?.some((run) => run.runId === runId)
        )
          notified = true;
      }
      throw new Error("Missing native notification settlement");
    },
  };
}
