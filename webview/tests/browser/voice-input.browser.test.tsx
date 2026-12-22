import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import {
  captureVoice,
  voiceRequest,
  finishVoiceOnSwitch,
} from "../../src/composer/useVoiceRecorder";
import { ComposerInputRow } from "../../src/composer/ChatComposer";
import { fitComposer } from "../../src/viewport/fitComposer";
import { selectVoiceVendor } from "../../src/ui/voice";
import "../../src/composer/VoiceBar.css";
import { VoiceSettings } from "../../src/sidebar/VoiceSettings";
import { trimmedHtml } from "../../src/dev/debugSnapshot";
import { initFrame } from "../fakeSocket";
import { agent, workspace } from "../helpers/fixtures";
import {
  box,
  button,
  centerY,
  cleanupSocketApp,
  emulateTouch,
  expectInViewport,
  expectNoHorizontalOverflow,
  get,
  mountSocketApp,
  tapCenter,
} from "../helpers/appBrowserKit";
import { expectSegmentHighlight } from "../helpers/segmented";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(() => {
  cleanupSocketApp();
  cleanup();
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

it("shows the whole multi-line transcript when the recording row gives way to the draft", () => {
  const textareaRef = { current: null as HTMLTextAreaElement | null };
  const editor = (capturing: boolean) => (
    <div className="input-area">
      <ComposerInputRow capturing={capturing} textareaRef={textareaRef}>
        <textarea className="chat-input" ref={textareaRef} rows={1} />
      </ComposerInputRow>
    </div>
  );
  const view = render(editor(false));
  const input = textareaRef.current!;
  const singleLine = input.clientHeight;
  view.rerender(editor(true));
  expect(input.scrollHeight).toBe(0);
  input.value = "First line\nSecond line\nThird line";
  fitComposer(input);
  view.rerender(editor(false));
  expect(input.clientHeight).toBeGreaterThan(singleLine);
  expect(input.clientHeight).toBe(input.scrollHeight);
  expect(document.activeElement).not.toBe(input);
});

it("encodes a playable draft on room switch, honours the first finish, and releases cancelled or late streams", async () => {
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
    const meters: (readonly number[])[] = [];
    const capture = captureVoice(
      stream,
      control.signal,
      "deepseek",
      (levels) => {
        meters.push(levels);
      },
      () => {},
    );
    await expect
      .poll(() => meters.filter((levels) => levels.some((v) => v > 0)).length)
      .toBeGreaterThanOrEqual(3);
    const onset = meters.find((levels) => levels.some((v) => v > 0))!;
    expect(Math.min(...onset)).toBe(0);
    expect(Math.max(...onset)).toBeLessThan(1);
    finishVoiceOnSwitch({ draftKey: "aside:a", finish: capture.finish }, "main");
    capture.finish("send");
    const clip = await capture.result;
    expect(clip.mode).toBe("draft");
    expect(clip.durationMs).toBeGreaterThan(0);
    expect(stream.active).toBe(false);
    const upload = voiceRequest(
      {
        ...clip,
        draftKey: "a",
        contextWs: "a",
        vendor: "deepseek",
        context: "请看这个 Codex 命令",
      },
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

it.each([
  { width: 390, height: 844, theme: "light" as const, minGap: 12 },
  { width: 320, height: 568, theme: "dark" as const, minGap: 10 },
])(
  "keeps a single-row mobile composer with separated mic target and blurs active textarea synchronously on tap at $width×$height ($theme)",
  async ({ width, height, theme, minGap }) => {
    onTestFinished(() => emulateTouch(false));
    await emulateTouch(true);
    await themedViewport(width, height, theme);
    // Use Qwen without a saved key so the real lazy CaptureTools path runs cleanly without
    // prompting for a hardware microphone in headless browsers.
    selectVoiceVendor("qwen");
    const ws = workspace("ws-voice-mobile", { agents: [agent("a")] });
    mountSocketApp(ws.id, initFrame([ws]));

    const inputRow = get(".input-row");
    const textarea = get<HTMLTextAreaElement>(".chat-input");
    const mic = page.getByRole("button", { name: "Voice input", exact: true }).element();

    expectNoHorizontalOverflow(0, document.documentElement, inputRow);
    const inputRect = box(textarea);
    const micRect = box(mic);
    // Preserve YAAT's single-row composer pill (not a 2-row card).
    expect(Math.abs(inputRect.bottom - micRect.bottom)).toBeLessThanOrEqual(2);
    // Maintain clear horizontal breathing room between textarea and mic icon.
    expect(micRect.left - inputRect.right).toBeGreaterThanOrEqual(minGap - 0.5);
    // Verify >=44x44 non-overlapping touch target (biased into the left separation margin
    // so thumb taps aimed at mic never graze textarea or collide with the right primary action).
    const hitLeft = micRect.left - (width <= 360 ? 5 : 6);
    const hitRight = micRect.right + 3;
    const hitTop = micRect.top - 4;
    const hitBottom = micRect.bottom + 4;
    expect(hitRight - hitLeft).toBeGreaterThanOrEqual(44);
    expect(hitBottom - hitTop).toBeGreaterThanOrEqual(44);
    for (const x of [hitLeft + 0.5, hitRight - 0.5]) {
      for (const y of [hitTop + 0.5, hitBottom - 0.5]) {
        expect(mic.contains(document.elementFromPoint(x, y))).toBe(true);
      }
    }
    // A slightly-left thumb tap in the separation margin must land on the mic, never textarea.
    expect(mic.contains(document.elementFromPoint(micRect.left - 4, centerY(micRect)))).toBe(true);

    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    let blurredDuringClick = false;
    let refocused = false;
    const onRefocus = () => {
      refocused = true;
    };
    const onDocumentClick = () => {
      blurredDuringClick = document.activeElement !== textarea;
      textarea.addEventListener("focus", onRefocus);
    };
    document.addEventListener("click", onDocumentClick, { once: true });

    await tapCenter(mic, true);
    expect(blurredDuringClick).toBe(true);
    expect(document.activeElement).not.toBe(textarea);

    const dismiss = page.getByRole("button", { name: "Dismiss voice error", exact: true });
    await expect.element(dismiss).toBeVisible();
    expect(document.activeElement).not.toBe(textarea);
    await tapCenter(dismiss.element(), true);
    await expect.element(dismiss).not.toBeInTheDocument();
    expect(refocused).toBe(false);
    expect(document.activeElement).not.toBe(textarea);
  },
);
