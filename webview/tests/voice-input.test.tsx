import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  appendTranscriptToDraft,
  useVoiceRecorder,
  voiceRequest,
  voiceDestination,
  voicePhase,
} from "../src/composer/useVoiceRecorder";
import { formatElapsed } from "../src/composer/VoiceRecorder";
import { saveVoiceKey, selectVoiceVendor, voiceVendor } from "../src/ui/voice";

afterEach(() => localStorage.clear());

it("keeps spoken punctuation and existing line breaks when appending to a draft", () => {
  expect(appendTranscriptToDraft("看一下", " Mermaid 图 ")).toBe("看一下 Mermaid 图");
  expect(appendTranscriptToDraft("先修这个。", "然后跑测试")).toBe("先修这个。然后跑测试");
  expect(appendTranscriptToDraft("first\n", "second")).toBe("first\nsecond");
  expect(formatElapsed(65)).toBe("1:05");
});

it.each(["qwen", "gemini"] as const)(
  "points to Voice settings before requesting the microphone for %s without a key",
  (vendor) => {
    selectVoiceVendor(vendor);
    const { result, rerender } = renderHook(
      (draftKey: string) =>
        useVoiceRecorder({
          draftKey,
          contextWs: draftKey,
          workspaces: [{ id: "a" }, { id: "b" }],
          onTranscript: () => {
            throw new Error("Unexpected transcription");
          },
        }),
      { initialProps: "a" },
    );
    act(() => result.current.start());
    expect(result.current.error).toContain("Sidebar → Voice");
    expect(result.current.pending).toBe(false);
    expect(result.current.canRetry).toBe(false);
    rerender("b");
    expect(result.current.error).toBeNull();
    rerender("a");
    expect(result.current.error).toContain("Sidebar → Voice");
    act(() => result.current.dismissError());
    expect(result.current.error).toBeNull();
  },
);

it("binds each clip to its original provider through cancellation and key rotation", () => {
  const url = "https://example.test/preview/abc12345/?ws=other";
  const clip = {
    draftKey: "a&b",
    contextWs: "a&b",
    blob: new Blob([], { type: "audio/mp4" }),
    durationMs: 1234,
    mode: "draft" as const,
    vendor: voiceVendor(),
  };
  const control = new AbortController();
  const serverKey = voiceRequest(clip, control.signal, url);
  expect(new URL(serverKey.url).searchParams.get("vendor")).toBe("deepseek");
  expect(serverKey.headers.has("X-Voice-Api-Key")).toBe(false);
  expect(serverKey.headers.has("X-Voice-Context")).toBe(false);

  selectVoiceVendor("gemini");
  const clientClip = {
    ...clip,
    vendor: voiceVendor(),
    context: "  Laffey\n\0   语音 🐬 Bearer private " + "长".repeat(400),
  };
  const first = crypto.randomUUID();
  saveVoiceKey("gemini", first);
  const request = voiceRequest(clientClip, control.signal, url);
  expect(request.url).toBe(
    "https://example.test/preview/abc12345/api/transcribe?ws=a%26b&vendor=gemini",
  );
  expect(request.headers.get("X-Voice-Api-Key")).toBe(first);
  expect(request.headers.get("X-Voice-Duration-Ms")).toBe("1234");
  expect(request.headers.get("Content-Type")).toBe("audio/mp4");
  const excerpt = Buffer.from(request.headers.get("X-Voice-Context")!, "base64");
  expect(excerpt.length).toBeLessThanOrEqual(1024);
  expect(excerpt.toString()).toMatch(/^Laffey 语音 🐬 \[redacted\] 长+$/u);
  expect(request.redirect).toBe("error");
  expect(request.mode).toBe("same-origin");
  control.abort();
  expect(request.signal.aborted).toBe(true);

  selectVoiceVendor("qwen");
  saveVoiceKey("qwen", crypto.randomUUID());
  const rotated = crypto.randomUUID();
  saveVoiceKey("gemini", rotated);
  const retry = voiceRequest(clientClip, new AbortController().signal, url);
  expect(retry.url).toBe(request.url);
  expect(retry.headers.get("X-Voice-Context")).toBe(request.headers.get("X-Voice-Context"));
  expect(retry.headers.get("X-Voice-Api-Key")).toBe(rotated);
  expect(retry.signal.aborted).toBe(false);
  saveVoiceKey("gemini", "");
  expect(() => voiceRequest(clientClip, new AbortController().signal, url)).toThrow(/Voice/);
});

it("routes a late result only to its original workspace and never sends when the target is no longer active", () => {
  const request = new AbortController();
  const clip = { contextWs: "a", draftKey: "a", mode: "send" as const };
  const target = { draftKey: "a", workspaces: [{ id: "a" }, { id: "b" }] };
  const deliver = () => voiceDestination(clip, request.signal, target);
  const phase = () => voicePhase({ ...clip, phase: "transcribing" }, target.draftKey);
  expect(phase()).toBe("transcribing");
  expect(deliver()).toEqual({ draftKey: "a", mode: "send" });
  target.draftKey = "b";
  expect(phase()).toBe("idle");
  expect(deliver()).toEqual({ draftKey: "a", mode: "draft" });
  target.workspaces.shift();
  expect(deliver()).toBeNull();
  target.workspaces.push({ id: "a" });
  target.draftKey = "a";
  request.abort();
  expect(deliver()).toBeNull();
});

it("keeps late dock sends and retries out of unrelated editor drafts", () => {
  const selection = {};
  const clip = { contextWs: "a", draftKey: "a", mode: "send" as const, sendRevision: selection };
  const target = { draftKey: "a", workspaces: [{ id: "a" }] };
  const signal = new AbortController().signal;
  const resolve = (revision: object) =>
    voiceDestination(clip, signal, { ...target, sendRevision: () => revision })?.mode;
  expect(resolve(selection)).toBe("send");
  expect(
    voiceDestination(clip, signal, { ...target, sendRevision: () => selection }, true)?.mode,
  ).toBe("draft");
  expect(resolve({})).toBe("draft");
});
