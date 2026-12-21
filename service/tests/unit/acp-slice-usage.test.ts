import * as fs from "node:fs";
import * as path from "node:path";
import { isContextOverflow } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { FALLBACK_MODELS } from "../../src/acp-provider/primitives/models";
import { NativeTools } from "../../src/acp-provider/stream/native-tools";
import { webSearchSummary } from "../../src/acp-provider/stream/transcript";
import { collectNativeFiles, type ToolUpdate } from "../../src/acp-provider/acp/events";
import { updates } from "../snap/agy-tools.json";
import { searchLog, summary } from "../snap/agy-search";
import { PiEventWriter } from "../../src/acp-provider/stream/pi-events";
import { SliceUsage } from "../../src/acp-provider/stream/slice-usage";
import { emptyUsage } from "../../src/acp-provider/stream/usage";
import { acpProfileLayout } from "../../src/storage/layout";
import { assistant, checkpoint, turn } from "../snap/agy-slices.json";
import { testDirectory } from "./helpers/temp-directory";

const lines = (rows: object[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const model = { ...FALLBACK_MODELS[0], contextWindow: 258000 };
const aggregate = {
  ...emptyUsage(),
  input: 7721,
  cacheRead: 760575,
  output: 1921,
  totalTokens: 770217,
};
function setup(history: object[] = []) {
  const pi = path.join(testDirectory("acp-slices-"), "pi-home");
  const layout = acpProfileLayout(pi);
  const file = layout.acpTranscriptFile("session");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (history.length) fs.writeFileSync(file, lines(history));
  return { file, slices: new SliceUsage(layout.acpGeminiDir, "session", model) };
}

describe("agy prompt across Pi message boundaries", () => {
  it("recovers the latest matching Markdown and sources across chunks and rejects stale rows", () => {
    const layout = acpProfileLayout(path.join(testDirectory("acp-search-"), "pi-home"));
    const file = layout.acpTranscriptFile("session");
    const full = layout.acpFullTranscriptFile("session");
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const query = 'RFC 9110 "418"';
    const now = Date.now();
    const read = () => webSearchSummary(layout.acpGeminiDir, "session", query, now);
    fs.writeFileSync(file, searchLog(query, "old", now - 60000));
    expect(read()).toBeUndefined();
    fs.appendFileSync(file, searchLog(query));
    expect(read()).toBe(summary);
    const body = "文".repeat(50000) + summary;
    fs.writeFileSync(
      full,
      searchLog(query, "previous") + searchLog(query, body) + searchLog("another query") + "{",
    );
    expect(read()).toBe(body);
  });

  it("carries a read completed between Pi slices exactly once into the next file inventory", async () => {
    const dir = testDirectory("native-slice-");
    const native = new NativeTools(dir, "session", dir, "compact");
    const [start, end] = updates.filter((u) => u.name === "read_file") as ToolUpdate[];
    const first = new PiEventWriter(model);
    native.accept(start, first);
    first.done("toolUse");
    native.accept(end, first);
    const next = new PiEventWriter(model);
    native.flush(next);
    native.accept(end, next);
    next.done("stop");
    const read = new Set<string>(),
      modified = new Set<string>();
    collectNativeFiles(next.message, read, modified);
    expect([...read]).toEqual([path.join(dir, "notes.txt")]);
    const edits = new PiEventWriter(model);
    for (const update of updates.filter((u) => u.name === "edit_file"))
      native.accept(update as ToolUpdate, edits);
    edits.done("stop");
    collectNativeFiles(edits.message, read, modified);
    expect([...modified]).toEqual([...read]);
    for await (const event of next.stream)
      if (event.type === "thinking_end")
        expect(event).toMatchObject({ nativeTool: { id: start.toolCallId, status: "completed" } });
  });

  it("preserves background placement when a plan follows whitespace in a thinking block", async () => {
    const writer = new PiEventWriter(model);
    writer.thinking(" \n");
    writer.thinking("\n[Antigravity plan]\n", true);
    writer.done("stop");
    const events = [];
    for await (const event of writer.stream) events.push(event);
    expect(events.find((e) => e.type === "thinking_end")).toMatchObject({
      backgroundToolActivity: true,
    });
    expect(writer.message.content[0]).toMatchObject({ backgroundToolActivity: true });
  });

  it("replays only newly completed inferences; occupancy is not uncached input", () => {
    const { file, slices } = setup(turn);
    for (const [i, message] of assistant.entries()) {
      fs.appendFileSync(file, lines(turn.slice(i * 2, i * 2 + 2)));
      slices.observe(message.usage.totalTokens);
      const usage = message.stopReason === "toolUse" ? slices.tool() : slices.terminal(aggregate);
      const row = turn[i * 2 + 1];
      expect(usage).toMatchObject({
        input: row.input_tokens,
        output: row.output_tokens,
        cacheRead: row.cache_read_tokens,
        totalTokens: message.usage.totalTokens,
      });
    }
  });

  it("sums delayed tool rows but bounds a delayed terminal batch under Pi's actual overflow check", () => {
    for (const stopReason of ["toolUse", "stop"] as const) {
      const { file, slices } = setup();
      fs.writeFileSync(file, lines(turn));
      const writer = new PiEventWriter(model);
      writer.message.usage = stopReason === "toolUse" ? slices.tool() : slices.terminal(aggregate);
      writer.done(stopReason);
      const { input, cacheRead, output, totalTokens } = writer.message.usage;
      expect({ input, output, totalTokens }).toEqual({
        input: 7721,
        output: 1921,
        totalTokens: 257767,
      });
      expect(input + cacheRead).toBe(stopReason === "stop" ? 257547 : 768296);
      expect(isContextOverflow(writer.message, model.contextWindow)).toBe(false);
      expect(
        isContextOverflow(
          { ...writer.message, stopReason: "stop", usage: aggregate },
          model.contextWindow,
        ),
      ).toBe(true);
    }
  });

  it("skips checkpoint rows across reads, waits for LF and resets on rotation and truncation", () => {
    const { file, slices } = setup();
    fs.writeFileSync(file, lines(checkpoint.slice(0, 1)));
    expect(slices.tool().input).toBe(0);
    fs.appendFileSync(file, lines(checkpoint.slice(1)) + lines(turn.slice(0, 2)).trimEnd());
    expect(slices.tool().input).toBe(0);
    fs.appendFileSync(file, "\n");
    expect(slices.tool().input).toBe(2564);
    expect(slices.tool().input).toBe(0);
    fs.renameSync(file, file + ".old");
    fs.writeFileSync(file, "\n".repeat(70000) + lines(turn.slice(2, 4)));
    expect(slices.tool().input).toBe(2589);
    fs.writeFileSync(file, lines(turn.slice(4)));
    expect(slices.terminal(aggregate)).toMatchObject({
      input: 2568,
      output: 220,
      cacheRead: 254979,
    });
  });

  it("does not reuse a previous slice's occupancy when the next update is absent", () => {
    for (const flushed of [true, false]) {
      const { file, slices } = setup();
      fs.writeFileSync(file, lines(turn.slice(0, 4)));
      slices.observe(257472);
      expect(slices.tool().totalTokens).toBe(257472);
      if (flushed) fs.appendFileSync(file, lines(turn.slice(4)));
      expect(slices.terminal(aggregate)).toMatchObject({
        input: 2568,
        output: 220,
        cacheRead: 254979,
        totalTokens: 257767,
      });
    }
  });

  it("uses terminal usage without a file and subtracts earlier slices if the tail is late", () => {
    const { file, slices } = setup();
    slices.observe(254978);
    expect(slices.tool()).toMatchObject({ input: 0, output: 0, totalTokens: 254978 });
    fs.writeFileSync(file, lines(turn.slice(0, 4)));
    slices.observe(257472);
    expect(slices.tool()).toMatchObject({ input: 5153, output: 1701, cacheRead: 505596 });
    slices.observe(257767);
    expect(slices.terminal(aggregate)).toMatchObject({
      input: 2568,
      output: 220,
      cacheRead: 254979,
      totalTokens: 257767,
    });
    const missing = setup().slices;
    for (const message of assistant) missing.observe(message.usage.totalTokens);
    const fallback = missing.terminal(aggregate);
    expect(fallback.input).toBe(7721);
    expect(fallback.input + fallback.cacheRead).toBe(257767);
    const only = {
      ...emptyUsage(),
      input: 2568,
      output: 220,
      cacheRead: 254979,
      totalTokens: 257767,
    };
    expect(setup().slices.terminal(only)).toMatchObject({
      input: 2568,
      output: 220,
      cacheRead: 254979,
      totalTokens: 257767,
    });
  });
});
