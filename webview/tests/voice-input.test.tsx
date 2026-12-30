import { expect, it } from "vitest";
import { appendTranscriptToDraft } from "../src/composer/useVoiceRecorder";
import { formatElapsed } from "../src/composer/VoiceRecorder";
it("keeps spoken punctuation and existing line breaks when appending to a draft", () => {
  expect(appendTranscriptToDraft("看一下", " Mermaid 图 ")).toBe("看一下 Mermaid 图");
  expect(appendTranscriptToDraft("先修这个。", "然后跑测试")).toBe("先修这个。然后跑测试");
  expect(appendTranscriptToDraft("first\n", "second")).toBe("first\nsecond");
  expect(formatElapsed(65)).toBe("1:05");
});
