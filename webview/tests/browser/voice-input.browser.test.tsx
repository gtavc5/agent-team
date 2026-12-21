import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { captureVoice, voiceRequest } from "../../src/composer/useVoiceRecorder";
import { VoiceSettings } from "../../src/sidebar/VoiceSettings";
import { trimmedHtml } from "../../src/dev/debugSnapshot";
import { button, expectInViewport, expectNoHorizontalOverflow } from "../helpers/appBrowserKit";
import { expectSegmentHighlight } from "../helpers/segmented";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

it("separates local voice keys and excludes them from debug HTML across popover toggles", async () => {
  await themedViewport(1280, 800, "light");
  render(<VoiceSettings sidebarOpen />);
  await button("Voice").click();
  const panel = page.getByRole("region", { name: "Voice" });
  const provider = page.getByRole("group", { name: "Voice provider" });
  await expect.element(button("DeepSeek")).toHaveAttribute("aria-pressed", "true");
  await expectSegmentHighlight(provider.element());
  expectInViewport(panel.element());
  await button("Gemini").click();
  const key = page.getByLabelText("API key");
  const secret = crypto.randomUUID();
  await key.fill(secret);
  expect(trimmedHtml().includes(secret)).toBe(false);
  await button("Qwen").click();
  await expect.element(key).toHaveValue("");
  await key.fill(crypto.randomUUID());
  await button("Close voice").click();
  await expect.element(button("Voice")).toHaveAttribute("aria-expanded", "false");
  await themedViewport(320, 420, "dark");
  await button("Voice").click();
  await expect.element(button("Qwen")).toHaveAttribute("aria-pressed", "true");
  await button("Gemini").click();
  await expect.element(key).toHaveValue(secret);
  await expectSegmentHighlight(provider.element());
  expectInViewport(panel.element());
  expectNoHorizontalOverflow(1, panel.element());
  await button("DeepSeek").click();
  await expect.element(key).toBeDisabled();
});

it("encodes a playable clip, honours the first finish, and releases cancelled or late streams", async () => {
  const ctx = new AudioContext();
  const tone = ctx.createOscillator();
  const open = () => {
    const audio = ctx.createMediaStreamDestination();
    audio.channelCount = 1;
    tone.connect(audio);
    return audio.stream;
  };
  try {
    tone.start();
    const control = new AbortController();
    const stream = open();
    const capture = captureVoice(
      stream,
      control.signal,
      "deepseek",
      () => {},
      () => {},
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    capture.finish("draft");
    capture.finish("send");
    const clip = await capture.result;
    expect(clip.mode).toBe("draft");
    expect(clip.durationMs).toBeGreaterThan(0);
    expect(stream.active).toBe(false);
    const upload = voiceRequest(
      { ...clip, workspaceId: "a", vendor: "deepseek", context: "请看这个 Codex 命令" },
      control.signal,
      location.href,
    );
    expect(upload.headers.get("Content-Type")).toBe(clip.blob.type);
    expect(upload.headers.has("X-Voice-Context")).toBe(true);
    const decoded = await ctx.decodeAudioData(await upload.arrayBuffer());
    expect(decoded.duration).toBeGreaterThan(0);

    const second = open();
    const pending = captureVoice(
      second,
      control.signal,
      "deepseek",
      () => {},
      () => {},
    );
    pending.finish("send");
    control.abort();
    await expect(pending.result).rejects.toMatchObject({ name: "AbortError" });
    expect(second.active).toBe(false);

    const late = open();
    expect(() =>
      captureVoice(
        late,
        control.signal,
        "deepseek",
        () => {},
        () => {},
      ),
    ).toThrow();
    expect(late.active).toBe(false);
  } finally {
    tone.stop();
    await ctx.close();
  }
});
