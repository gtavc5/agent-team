import * as fs from "node:fs";
import * as path from "node:path";
import { agentLoop, type AgentEvent } from "@earendil-works/pi-agent-core";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import { mapSessionUpdate, type ToolUpdate } from "../../src/acp-provider/acp/events";
import { FALLBACK_MODELS } from "../../src/acp-provider/primitives/models";
import { NativeTools } from "../../src/acp-provider/stream/native-tools";
import { PiEventWriter } from "../../src/acp-provider/stream/pi-events";
import { yaatLayout } from "../../src/storage/layout";
import { testDirectory } from "../unit/helpers/temp-directory";
import { updates } from "./agy-tools.json";
import { readRecording, recordingPath } from "./harness";
import { piFrame, piFrames } from "./pi-wire";
import type { PiFrame } from "./fixture";

import { searchLog } from "./agy-search";
export { summary } from "./agy-search";

// Replace the final assistant slice of the recorded Pi RPC turn with Pi's own
// loop and stdout serializer running the provider over recorded ACP updates.
export async function nativeTape(mode: "compact" | "abort" | "complete" = "complete") {
  const dir = testDirectory("native-tools-");
  const layout = yaatLayout(dir);
  const file = layout.acpFullTranscriptFile("session");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, searchLog(updates.find((u) => u.name === "search_web")!.args.query!));
  const tape = readRecording(recordingPath("pi", "antigravity-acp-turn"));
  const mib = 1024 * 1024;
  const image = path.join(dir, "photo.PNG");
  const pdf = path.join(dir, "book.pdf");
  for (const [name, size] of [
    [image, 12],
    [pdf, 8],
  ] as const) {
    fs.writeFileSync(name, "");
    fs.truncateSync(name, (mode === "compact" ? 20 : size) * mib);
  }
  const frame = (i: number) => (tape.entries[i] as { frame?: PiFrame }).frame;
  const types = tape.entries.map((_, i) => frame(i)?.type);
  const start = types.lastIndexOf("message_start");
  const end = types.lastIndexOf("message_end");
  const read = tape.entries.findIndex((_, i) => frame(i)?.type === "tool_execution_start");
  (frame(read)!.args as { path: string }).path = "@" + image;
  const native = new NativeTools(layout.acpGeminiDir, "session", dir, "compact");
  const model = FALLBACK_MODELS[0];
  const writer = new PiEventWriter(model);
  writer.text("Before");
  for (const row of structuredClone(updates)) {
    if (row.name === "read_file") row.args.Path = "book.pdf";
    for (const a of mapSessionUpdate({ sessionId: "session", update: row as ToolUpdate })) {
      if (a.type === "tool") native.accept(a.update, writer);
    }
    if (mode === "abort" && row.name === "read_file") break;
  }
  if (mode === "abort") {
    writer.fail(new Error("Interrupted"), true);
    tape.entries[types.indexOf("agent_settled")] = {
      t: tape.entries[end].t,
      frame: piFrames("interrupt-abort").find((f) => f.type === "agent_settled")!,
    };
  } else {
    writer.text("After");
    writer.done("stop");
  }
  expect(writer.message.content.some((b) => b.type === "toolCall")).toBe(false);
  if (mode !== "abort")
    expect(
      writer.message.content
        .filter((b) => b.type === "thinking")
        .map((b) => b.thinking)
        .join(""),
    ).toContain(JSON.stringify(pdf));
  const serializer = new URL(
    "./modes/json-event.js",
    import.meta.resolve("@earendil-works/pi-coding-agent"),
  );
  const { toJsonEvent } = (await import(serializer.href)) as {
    toJsonEvent: (event: AgentEvent) => PiFrame;
  };
  const loop = agentLoop(
    [],
    { messages: [] },
    { model, convertToLlm },
    undefined,
    () => writer.stream,
  );
  const frames: PiFrame[] = [];
  for await (const event of loop) {
    if (
      event.type === "message_update" ||
      event.type === "message_start" ||
      event.type === "message_end"
    )
      frames.push(toJsonEvent(event));
    expect(event.type).not.toBe("tool_execution_start");
  }
  if (mode === "compact") frames.push(piFrame("compaction_start"), piFrame("compaction_end"));
  const t = tape.entries[start].t;
  tape.entries.splice(start, end - start + 1, ...frames.map((frame) => ({ t, frame })));
  return { tape, dir };
}
