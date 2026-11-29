import { afterEach, expect, it, vi } from "vitest";
import Elk from "../src/chat/elkWorkerBridge";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["error", "messageerror"])("multiplexes layouts and recovers from %s", async (event) => {
  vi.useFakeTimers();
  const workers: FakeWorker[] = [];
  class FakeWorker extends EventTarget {
    terminate = vi.fn();
    postMessage = vi.fn((m: { graph?: unknown }) => structuredClone(m));
    onmessage!: (answer: unknown) => void;
    constructor() {
      super();
      workers.push(this);
    }
  }
  vi.stubGlobal("Worker", FakeWorker);
  const node = { id: "a", fn: () => {}, dom: document.body, sym: Symbol() };
  const graph = { id: "root", children: [node], same: node, cycle: {} };
  graph.cycle = graph;
  const layout = () => new Elk().layout(graph);
  const [first, second] = [layout(), layout()];
  const [worker] = workers;
  expect(workers).toHaveLength(1);
  const a = { id: "a" };
  expect(worker.postMessage.mock.calls[1][0].graph).toEqual({ id: "root", children: [a], same: a });
  worker.onmessage({ data: { id: 1, data: { id: "answer" } } });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await first).toEqual({ id: "answer" });
  expect(worker.terminate).not.toHaveBeenCalled();
  const failures = Promise.all([second, layout()].map((p) => expect(p).rejects.toThrow(event)));
  worker.dispatchEvent(new Event(event));
  await failures;
  expect(worker.terminate).toHaveBeenCalledOnce();
  const next = layout();
  workers[1].onmessage({ data: { id: 1, data: { id: "recovered" } } });
  await vi.advanceTimersByTimeAsync(1);
  expect(await next).toEqual({ id: "recovered" });
  const busy = layout();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(workers[1].terminate).not.toHaveBeenCalled();
  workers[1].onmessage({ data: { id: 2, data: {} } });
  await vi.advanceTimersByTimeAsync(30_001);
  await busy;
  expect(workers[1].terminate).toHaveBeenCalledOnce();
});

it("lays out offline without a Web Worker", async () => {
  vi.stubGlobal("Worker", undefined);
  const result = await new Elk().layout({
    id: "root",
    children: [{ id: "a", width: 20, height: 10 }],
  });
  expect(result.children?.[0].x).toBeGreaterThanOrEqual(0);
});
