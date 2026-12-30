import { getSystemMessageText } from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  convertToLlm,
  estimateTokens,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { registerCompaction } from "../../src/acp-provider/compaction";
import { FALLBACK_MODELS } from "../../src/acp-provider/primitives/models";
import type { AntigravityRuntime } from "../../src/acp-provider/runtime";
import { emptyUsage } from "../../src/acp-provider/stream/usage";
import {
  MAX_PROMPT_BYTES,
  buildPromptParts,
  utf8Bytes,
} from "../../src/acp-provider/stream/context";
import { compactionSession, offlineRuntime } from "./helpers/pi-compaction";
import { htmlCompaction, recordedMessages } from "./helpers/pi-recordings";

function promptBytes(session: SessionManager) {
  const messages = convertToLlm(session.buildSessionProjection().messages);
  const { prompt, truncatedToolResults } = buildPromptParts({ messages }, true);
  expect(truncatedToolResults).toBe(0);
  return prompt.reduce((total, block) => {
    if (block.type === "text") return total + utf8Bytes(block.text);
    if (block.type === "resource" && "text" in block.resource)
      return total + utf8Bytes(block.resource.text);
    return total;
  }, 0);
}

// The excerpt starts at the first retained reply. Prefix one recorded turn to
// give Pi a discardable turn and let its own cut finder propose the recorded boundary.
async function incident(scenario: "recorded" | "reserve" | "overflow") {
  const { retained, checkpoint, system, followUp } = htmlCompaction();
  const history = convertToLlm(buildSessionProjection(retained).messages);
  const base = Object.fromEntries(
    Object.entries(system.sections!).filter(
      ([key]) => !["agent_team_panel", "provider_panel", "subagent_delegation"].includes(key),
    ),
  );
  const livePrompt = getSystemMessageText({ ...system, sections: base });
  const suffix = scenario === "overflow" ? history.slice(-1) : history;
  const keep = suffix.reduce((n, m) => n + estimateTokens(m), 0);
  let summary = checkpoint.summary.split("<read-files>")[0].trimEnd();
  const confirmCheckpoint = vi.fn();
  const notify = vi.fn<AntigravityRuntime["notify"]>();
  const summarize = () => Promise.resolve({ summary, usage: emptyUsage() });
  const runtime = {
    getActiveAcpSessionId: () => "acp-prev",
    continuationIdentity: () => "cred-1",
    summarizeWarmSession: summarize,
    summarizeFreshSession: summarize,
    confirmCheckpoint,
    notify,
    invalidateSession: () => Promise.resolve(),
  } as unknown as AntigravityRuntime;
  const model = FALLBACK_MODELS.find((m) => m.id === "gemini-4-neon")!;
  let proposed: string | undefined;
  const { session, sessionManager } = await compactionSession(
    await offlineRuntime(),
    model,
    (pi) => {
      pi.on("session_before_compact", ({ preparation }) => {
        proposed = preparation.firstKeptEntryId;
      });
      registerCompaction(pi, runtime);
    },
    keep,
    livePrompt,
  );
  expect(session.systemPrompt.includes(livePrompt)).toBe(true);
  expect(utf8Bytes(session.systemPrompt)).toBeLessThan(utf8Bytes(getSystemMessageText(system)));
  sessionManager.appendMessage(system);
  const [question, answer] = recordedMessages("single-queue-order");
  const first = sessionManager.appendMessage(question);
  sessionManager.appendMessage(answer);
  if (scenario === "recorded") {
    // Preserve the recorded file inventory through a preceding native checkpoint.
    sessionManager.appendCompaction(
      checkpoint.summary,
      first,
      checkpoint.tokensBefore,
      checkpoint.details,
      true,
    );
  } else if (scenario === "reserve") {
    // Without the file list, only the missing extension sections force Pi to advance the cut.
    summary = "s".repeat(16_000);
  }
  const ids = history.map((m) => sessionManager.appendMessage(m));
  if (scenario === "overflow") {
    const baseline = SessionManager.inMemory(undefined, undefined, sessionManager.getBranch());
    baseline.appendCompaction("", ids.at(-1)!, 0);
    baseline.appendMessage({ ...followUp, content: "x" });
    summary = "S".repeat(MAX_PROMPT_BYTES - promptBytes(baseline) - 512);
  }
  return {
    session,
    sessionManager,
    confirmCheckpoint,
    notify,
    ids,
    followUp,
    checkpoint,
    proposed: () => proposed,
  };
}

it.each(["recorded", "reserve"] as const)(
  "fits the next request after manual compaction with missing live extension sections (%s)",
  async (scenario) => {
    const { session, sessionManager, ids, followUp, checkpoint, proposed } =
      await incident(scenario);
    const result = await session.compact();
    expect(proposed()).toBe(ids[0]);
    if (scenario === "recorded") {
      const { readFiles, modifiedFiles } = checkpoint.details as {
        readFiles: string[];
        modifiedFiles: string[];
      };
      expect(result.details).toMatchObject({ readFiles, modifiedFiles });
      sessionManager.appendMessage(followUp);
    } else {
      sessionManager.appendMessage({ ...followUp, content: "f".repeat(16_000) });
    }
    expect(promptBytes(sessionManager)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
    expect(result.firstKeptEntryId).toBe(ids[1]);
  },
);

it("cancels when the summary leaves less than 4 KB for the next prompt", async () => {
  const { session, sessionManager, confirmCheckpoint, notify, ids, proposed } =
    await incident("overflow");
  await expect(session.compact()).rejects.toThrow("Compaction cancelled");
  expect(proposed()).toBe(ids.at(-1));
  expect(sessionManager.getLeafId()).toBe(ids.at(-1));
  expect(confirmCheckpoint).not.toHaveBeenCalled();
  expect(notify.mock.lastCall?.[1]).toContain(`${MAX_PROMPT_BYTES} bytes`);
});
