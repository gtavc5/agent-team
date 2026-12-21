import { expect, it } from "vitest";
import { UsageReadQueue } from "../../src/usage/read-queue";

it("bounds reading and keeps the running worker ahead of a failed refresh", async () => {
  const queue = new UsageReadQueue("Reader busy");
  const started: number[] = [];
  let release!: () => void;
  const active = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = queue.read(async () => {
    started.push(1);
    await active;
  });
  const record = (n: number) => () => Promise.resolve(started.push(n));
  const failed = queue.read(record(2), () => Promise.reject(new Error("Refresh failed")));
  const waiting = Array.from({ length: 6 }, (_, i) => queue.read(record(i + 3)));
  await expect(queue.read(record(10))).rejects.toThrow("Reader busy");
  await expect(failed).rejects.toThrow("Refresh failed");
  const next = queue.read(record(9));
  expect(started).toEqual([1]);
  release();
  await Promise.all([first, ...waiting, next]);
  expect(started).toEqual([1, 3, 4, 5, 6, 7, 8, 9]);
});
