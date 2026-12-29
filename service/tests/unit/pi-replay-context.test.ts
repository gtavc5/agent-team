import { ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { replayNeedsCompaction } from "../../src/session/pi-replay-context";
import { offlineRuntime } from "./helpers/pi-compaction";
import { htmlCompaction } from "./helpers/pi-recordings";

it("counts ACP system sections on a provider switch and after compaction", async () => {
  const runtime = await offlineRuntime();
  const registry = new ModelRegistry(runtime);
  const model = runtime.getModels("openai").find((m) => m.api === "openai-responses")!;
  const { retained, checkpoint, system, followUp } = htmlCompaction();
  const session = SessionManager.inMemory(undefined, undefined, retained);
  const check = (contextWindow: number) =>
    replayNeedsCompaction(
      { ...model, contextWindow },
      session,
      registry,
      `${model.provider}/${model.id}`,
    );

  // The checkpoint supplies the active system sections absent from the retained messages.
  expect(check(56_000)).toBe(false);
  session.appendMessage(system);
  expect(check(56_000)).toBe(true);
  expect(check(72_000)).toBe(false);

  session.appendCompaction(
    checkpoint.summary,
    checkpoint.firstKeptEntryId,
    checkpoint.tokensBefore,
  );
  session.appendMessage(followUp);
  expect(() => check(72_000)).toThrow(
    "The retained Pi context exceeds the replay budget after compaction",
  );
  expect(check(90_000)).toBe(false);
});
