import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { testDirectory } from "./helpers/temp-directory";
import { DatabaseSync } from "node:sqlite";
import { it, expect } from "vitest";
import { readLifecycle, lifecycleWriter } from "../../src/session/lifecycle";

it("waits for the initial exclusive schema transaction on the reader thread", async () => {
  const baseDir = testDirectory("stats-schema-");
  const dir = join(baseDir, "state");
  mkdirSync(dir);
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `const {parentPort,workerData}=require('node:worker_threads');
 const db=new (require('node:sqlite').DatabaseSync)(workerData.file);
 db.exec('BEGIN EXCLUSIVE');parentPort.postMessage('locked');
 Atomics.wait(workerData.signal,0,0,2000);Atomics.wait(workerData.signal,0,1,20);db.close();`,
    { eval: true, workerData: { file: join(dir, "lifecycle.sqlite"), signal } },
  );
  try {
    await once(worker, "message");
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    expect(readLifecycle(baseDir, "ws")).toEqual([]);
  } finally {
    await worker.terminate();
  }
});

it("retains a boundary after another writer holds the lifecycle database", async () => {
  const baseDir = testDirectory("stats-contention-");
  const write = lifecycleWriter({ dataDir: baseDir, workspaceId: "ws" }, "pi", () => "thread")!;
  const step = { turnId: "turn", stepId: "step", kind: "model" as const };
  write({ ...step, marker: "stepStart", at: 1 });
  {
    using db = new DatabaseSync(join(baseDir, "state", "lifecycle.sqlite"));
    db.exec("BEGIN IMMEDIATE");
    write({ ...step, marker: "firstDelta", at: 2 });
  }
  await expect
    .poll(() => readLifecycle(baseDir, "ws").map((m) => m.marker))
    .toEqual(["stepStart", "firstDelta"]);
});
