import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_GEMINI_POOL_PRIORITY, GeminiPoolRouter } from "../../src/quota/gemini-pools";
import type { PromptEnvelope, SendHooks, SessionConfig } from "../../src/session/types";
import { FakeHost, FakeSession } from "./fakes";
import { createWorkspace, workspaceCallbacks } from "./helpers/workspace-fixture";

const [agy, google] = DEFAULT_GEMINI_POOL_PRIORITY;
const acp = `${agy}/gemini-4-neon`,
  ultra = `${google}/gemini-4-neon`;
const catalog = [acp, ultra].map((id) => ({ id }));
const now = 1_800_000_000_000;

class RoutedSession extends FakeSession {
  routedModel?: string;
  setRoutedModel(model: string, effort?: string) {
    this.routedModel = model;
    this.setModel(model, effort, false);
    return Promise.resolve();
  }
  override send(input: PromptEnvelope, hooks?: SendHooks) {
    const { inputId } = input;
    hooks?.onBeforeWrite?.({
      inputId,
      generation: 0,
      beforeLeafId: null,
      beforeEntryCount: 0,
      startedAt: Date.now(),
    });
    const receipt = super.send(input);
    this.emit("user_message_accepted", { inputId });
    return receipt;
  }
}
class Host extends FakeHost {
  override createSession(_id: string, config: SessionConfig) {
    return (this.lastSession = new RoutedSession(config));
  }
}
function harness() {
  vi.useFakeTimers({ now });
  const host = new Host();
  const router = new GeminiPoolRouter({
    priority: () => DEFAULT_GEMINI_POOL_PRIORITY,
    acpReady: () => true,
    acpRows: () => [],
    changed: () => {},
  });
  router.setModels(catalog);
  const callbacks = {
    ...workspaceCallbacks,
    geminiPools: router,
    takeStartSlot: (ms = 0) => ms,
  };
  const room = createWorkspace(host, callbacks, acp, {
    backend: "pi",
    effort: "high",
  });
  return {
    ws: room.ws,
    session: host.lastSession as RoutedSession,
    pools: callbacks.geminiPools,
  };
}
afterEach(() => vi.useRealTimers());

it("holds new inputs in FIFO order through double exhaustion", async () => {
  const { ws, pools, session } = harness();
  pools.exhausted(acp, now + 8000);
  pools.exhausted(ultra, now + 6000);
  await ws.sendMessage("work");
  await ws.sendMessage("more");
  expect(ws.messages.filter((m) => m.status === "queued")).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(6000);
  expect(session.sent).toEqual(["work"]);
  expect(session.routedModel).toBe(ultra);
});
