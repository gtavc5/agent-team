import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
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
            `${backend}/${name} has no recording; run: npm run capture -- ${backend} ${name}`,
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
