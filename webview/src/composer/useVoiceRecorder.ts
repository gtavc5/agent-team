import { cleanVoiceContext } from "../../../shared/voice-context";
import { useState, useRef, useCallback, useLayoutEffect } from "react";
import { readVoiceKey, voiceVendor, voiceVendors, type VoiceVendor } from "../ui/voice";

export type VoicePhase = "idle" | "recording" | "transcribing";
export type VoiceFinishMode = "draft" | "send";

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

const VOICE_AUDIO_BITS_PER_SECOND = 48_000;

const VOICE_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  channelCount: { ideal: 1 },
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

function createMediaRecorder(stream: MediaStream, preferred?: string): MediaRecorder {
  const attempts: MediaRecorderOptions[] = preferred
    ? [
        { mimeType: preferred, audioBitsPerSecond: VOICE_AUDIO_BITS_PER_SECOND },
        { mimeType: preferred },
        { audioBitsPerSecond: VOICE_AUDIO_BITS_PER_SECOND },
      ]
    : [{ audioBitsPerSecond: VOICE_AUDIO_BITS_PER_SECOND }];
  for (const opts of attempts) {
    try {
      return new MediaRecorder(stream, opts);
    } catch {}
  }
  return new MediaRecorder(stream);
}

async function openVoiceStream(current: () => boolean): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: VOICE_AUDIO_CONSTRAINTS });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (current() && (name === "OverconstrainedError" || name === "TypeError")) {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    throw err;
  }
}

function pickAudioMimeType() {
  for (const mime of PREFERRED_MIME_TYPES) {
    try {
      if (MediaRecorder.isTypeSupported?.(mime)) return mime;
    } catch {}
  }
}

export function appendTranscriptToDraft(existing: string, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return existing;
  if (!existing.trim()) return clean;
  if (/[\s\n]$/.test(existing) || /[。！？；：、，]$/.test(existing)) {
    return `${existing}${clean}`;
  }
  return `${existing} ${clean}`;
}

function voiceSupportError(): string | null {
  if (typeof window === "undefined") return "Voice input is unavailable.";
  if (window.isSecureContext === false) {
    return "Voice input requires an HTTPS connection.";
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    return "Voice recording is not supported in this browser.";
  }
  return null;
}

function describeMicError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Microphone permission was denied.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone was found.";
  }
  if (name === "NotReadableError") {
    return "Microphone is busy in another app.";
  }
  return err instanceof Error && err.message
    ? `Could not access microphone: ${err.message}`
    : "Could not access microphone.";
}

interface VoiceClip {
  context?: string;
  sendRevision?: object;
  vendor: VoiceVendor;
  durationMs: number;
  blob: Blob;
  draftKey: string;
  contextWs: string;
  note?: boolean;
  mode: VoiceFinishMode;
}

interface UseVoiceRecorderOptions {
  context?: () => string;
  sendRevision?: () => object;
  workspaces: readonly { id: string }[];
  draftKey: string;
  contextWs: string;
  note?: boolean;
  resolveDraftKey?: (key: string) => string;
  disabled?: boolean;
  allowSend?: boolean;
  onBeforeStart?: () => void;
  onTranscript: (text: string, draftKey: string, mode: VoiceFinishMode, note: boolean) => void;
  onNotice?: (message: string) => void;
}

export interface VoiceRecorderController {
  phase: VoicePhase;
  requesting: boolean;
  finishMode: VoiceFinishMode;
  elapsedSec: number;
  levels: readonly number[];
  error: string | null;
  canRetry: boolean;
  pending: boolean;
  start: () => void;
  cancel: () => void;
  finish: (mode: VoiceFinishMode) => void;
  retry: () => void;
  dismissError: () => void;
}

interface AudioContextConstructor {
  new (): AudioContext;
}

function getAudioContextCtor(): AudioContextConstructor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

const SILENT_METER: readonly number[] = Array(10).fill(0);

function startMeter(stream: MediaStream, onLevels: (levels: readonly number[]) => void) {
  const AudioCtx = getAudioContextCtor();
  if (!AudioCtx) return;
  let ctx: AudioContext | undefined;
  try {
    ctx = new AudioCtx();
    void ctx.resume?.().catch(() => {});
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    ctx.createMediaStreamSource(stream).connect(analyser);
    if (!analyser.getFloatTimeDomainData) {
      void ctx.close().catch(() => {});
      return;
    }
    const samples = new Float32Array(analyser.fftSize);
    let interrupted = false;
    let frames = 0;
    let voiced = 0;
    let levels = SILENT_METER;
    const timer = setInterval(() => {
      if (ctx?.state !== "running") {
        interrupted = true;
        return;
      }
      analyser.getFloatTimeDomainData(samples);
      frames++;
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      const rms = Math.sqrt(sum / samples.length);
      if (rms >= 0.008) voiced++;
      levels = [...levels.slice(1), Math.log1p(250 * rms) / Math.log1p(250)];
      onLevels(levels);
    }, 80);
    return () => {
      clearInterval(timer);
      // The recorder may keep receiving speech while the meter is suspended.
      const silent = !interrupted && ctx?.state === "running" && frames >= 2 && voiced < 2;
      void ctx?.close().catch(() => {});
      return silent;
    };
  } catch {
    void ctx?.close().catch(() => {});
  }
}

// The stream may arrive after a permission prompt has been cancelled.
export function captureVoice(
  stream: MediaStream,
  signal: AbortSignal,
  vendor: VoiceVendor,
  onLevels: (levels: readonly number[]) => void,
  onElapsed: (seconds: number) => void,
) {
  const release = () => {
    for (const track of stream.getTracks()) track.stop();
  };
  const preferred = pickAudioMimeType();
  let recorder: MediaRecorder;
  try {
    signal.throwIfAborted();
    recorder = createMediaRecorder(stream, preferred);
    // iOS Safari produces bloated fragmented MP4 with a timeslice. Flush only on stop.
    recorder.start();
  } catch (error) {
    release();
    throw error;
  }

  const chunks: Blob[] = [];
  const started = performance.now();
  const meter = startMeter(stream, onLevels);
  let mode: VoiceFinishMode = "draft";
  let durationMs: number | undefined;
  const finish = (choice: VoiceFinishMode) => {
    if (recorder.state === "inactive") return;
    mode = choice;
    durationMs = Math.round(performance.now() - started);
    recorder.stop();
  };
  // Stop a second below each provider limit to leave room for encoder padding.
  const limit = vendor === "deepseek" ? 119 : vendor === "qwen" ? 299 : Infinity;
  const timer = setInterval(() => {
    const seconds = Math.floor((performance.now() - started) / 1000);
    onElapsed(seconds);
    if (seconds >= limit) finish("draft");
  }, 250);
  type Capture = Pick<VoiceClip, "blob" | "durationMs" | "mode">;
  const result = new Promise<Capture | null>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      recorder.onstop = recorder.onerror = recorder.ondataavailable = null;
      clearInterval(timer);
      const silent = meter?.();
      release();
      return silent;
    };
    const abort = () => {
      cleanup();
      reject(new DOMException("Recording cancelled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    recorder.onerror = () => {
      cleanup();
      reject(new Error("Recording stopped unexpectedly."));
    };
    recorder.onstop = () => {
      const silent = cleanup();
      durationMs ??= Math.round(performance.now() - started);
      if (durationMs < 250 || silent) return resolve(null);
      resolve({
        blob: new Blob(chunks, {
          type: recorder.mimeType || chunks[0]?.type || preferred || "audio/webm",
        }),
        durationMs,
        mode,
      });
    };
  });
  return { finish, result };
}

function voiceKey(vendor: VoiceVendor) {
  const key = readVoiceKey(vendor);
  if (vendor !== "deepseek" && !key) {
    const name = voiceVendors.find(({ value }) => value === vendor)!.label;
    throw new Error(`Add a ${name} API key in Sidebar → Voice.`);
  }
  return key;
}

function contextHeader(raw: string, key?: string) {
  const text = cleanVoiceContext(raw, key);
  const buffer = new Uint8Array(1024);
  const { written } = new TextEncoder().encodeInto(text, buffer);
  return btoa(String.fromCharCode(...buffer.subarray(0, written)));
}

export function voiceRequest(clip: VoiceClip, signal: AbortSignal, pageUrl: string) {
  const url = new URL("api/transcribe", pageUrl);
  url.searchParams.set("ws", clip.contextWs);
  url.searchParams.set("vendor", clip.vendor);
  const headers = new Headers({
    "Content-Type": clip.blob.type || "audio/webm",
    "X-Voice-Duration-Ms": String(clip.durationMs),
  });
  const key = voiceKey(clip.vendor);
  const context = clip.context && contextHeader(clip.context, key);
  if (context) headers.set("X-Voice-Context", context);
  if (key) headers.set("X-Voice-Api-Key", key);
  return new Request(url, {
    method: "POST",
    headers,
    body: clip.blob,
    mode: "same-origin",
    redirect: "error",
    signal,
  });
}

export function voiceDestination(
  clip: Pick<VoiceClip, "mode" | "contextWs" | "draftKey" | "sendRevision">,
  signal: AbortSignal,
  target: Pick<
    UseVoiceRecorderOptions,
    "draftKey" | "resolveDraftKey" | "workspaces" | "disabled" | "sendRevision"
  >,
  degraded = false,
) {
  if (signal.aborted || !target.workspaces.some((ws) => ws.id === clip.contextWs)) return null;
  // A retry or late result cannot authorize sending a different draft or selection.
  const active =
    !degraded &&
    !target.disabled &&
    target.draftKey === clip.draftKey &&
    clip.sendRevision === target.sendRevision?.();
  return {
    draftKey: target.resolveDraftKey?.(clip.draftKey) ?? clip.draftKey,
    mode: active ? clip.mode : ("draft" as const),
  };
}

interface VoiceRun {
  controller: AbortController;
  contextWs: string;
  requesting?: boolean;
  draftKey: string;
  transcribing: boolean;
  sendRevision?: object;
  finish?: (mode: VoiceFinishMode) => void;
}

export function finishVoiceOnSwitch(run: Pick<VoiceRun, "draftKey" | "finish">, draftKey: string) {
  if (run.draftKey === draftKey || !run.finish) return;
  run.finish("draft");
  run.finish = undefined;
}

interface VoiceActivity {
  draftKey: string;
  phase: "requesting" | "recording" | "transcribing";
}

export function voicePhase(activity: VoiceActivity | null, draftKey: string) {
  return activity?.draftKey === draftKey ? activity.phase : "idle";
}

export function useVoiceRecorder({
  context,
  workspaces,
  draftKey,
  contextWs,
  note,
  resolveDraftKey,
  disabled = false,
  allowSend = true,
  sendRevision,
  onBeforeStart,
  onTranscript,
  onNotice,
}: UseVoiceRecorderOptions): VoiceRecorderController {
  const [activity, setActivity] = useState<VoiceActivity | null>(null);
  const phase = voicePhase(activity, draftKey);
  const [finishMode, setFinishMode] = useState<VoiceFinishMode>("draft");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [levels, setLevels] = useState(SILENT_METER);
  const [error, setError] = useState<{
    draftKey: string;
    contextWs: string;
    message: string;
  } | null>(null);
  const [failedClip, setFailedClip] = useState<VoiceClip | null>(null);
  const current = useRef<VoiceRun | null>(null);
  const latest = useRef({
    context,
    onTranscript,
    onNotice,
    draftKey,
    workspaces,
    resolveDraftKey,
    disabled,
    sendRevision,
  });
  useLayoutEffect(() => {
    latest.current = {
      context,
      onTranscript,
      onNotice,
      draftKey,
      workspaces,
      resolveDraftKey,
      disabled,
      sendRevision,
    };
  });

  const dismissError = useCallback(() => {
    setError(null);
    setFailedClip(null);
  }, []);

  const cancel = useCallback(() => {
    current.current?.controller.abort();
    current.current = null;
    setActivity(null);
    setElapsedSec(0);
    setLevels(SILENT_METER);
  }, []);

  const transcribe = useCallback(
    async (clip: VoiceClip, run: VoiceRun) => {
      run.transcribing = true;
      setActivity({ draftKey: clip.draftKey, phase: "transcribing" });
      setFinishMode(clip.mode);
      dismissError();
      const { signal } = run.controller;
      let text: string;
      let degraded: boolean;
      try {
        const res = await fetch(voiceRequest(clip, signal, location.href));
        const json: unknown = await res.json().catch(() => null);
        const body = json && typeof json === "object" ? json : {};
        if (!res.ok || !("text" in body) || typeof body.text !== "string") {
          throw new Error(
            "error" in body && typeof body.error === "string" && body.error
              ? body.error
              : res.status === 413
                ? "Recording is too large to upload."
                : `Transcription failed (${res.status})`,
          );
        }
        text = body.text.trim();
        degraded = "degraded" in body && body.degraded === true;
      } catch (error) {
        if (signal.aborted) return;
        setFailedClip(clip);
        setError({
          draftKey: clip.draftKey,
          contextWs: clip.contextWs,
          message:
            error instanceof Error && !(error instanceof TypeError)
              ? error.message
              : "Transcription failed.",
        });
        return;
      } finally {
        if (!signal.aborted) {
          current.current = null;
          setActivity(null);
        }
      }
      const destination = voiceDestination(clip, signal, latest.current, degraded);
      if (!destination) return;
      if (!text) {
        latest.current.onNotice?.("No speech detected.");
        return;
      }
      latest.current.onTranscript(text, destination.draftKey, destination.mode, !!clip.note);
    },
    [dismissError],
  );

  const start = useCallback(() => {
    if (disabled || current.current?.draftKey === draftKey) return;
    if (current.current || (failedClip && failedClip.draftKey !== draftKey)) {
      onNotice?.("Finish or dismiss the voice clip in the other session first.");
      return;
    }
    let vendor: VoiceVendor;
    try {
      vendor = voiceVendor();
      voiceKey(vendor);
    } catch (err) {
      setError({
        draftKey,
        contextWs,
        message:
          err instanceof DOMException
            ? "Could not access browser storage."
            : (err as Error).message,
      });
      return;
    }
    const unsupported = voiceSupportError();
    if (unsupported) {
      setError({ draftKey, contextWs, message: unsupported });
      return;
    }
    onBeforeStart?.();
    const run: VoiceRun = {
      controller: new AbortController(),
      draftKey,
      contextWs,
      requesting: true,
      transcribing: false,
    };
    current.current = run;
    const { signal } = run.controller;
    setActivity({ draftKey, phase: "requesting" });
    dismissError();
    setElapsedSec(0);
    setLevels(SILENT_METER);
    setFinishMode("draft");

    void (async () => {
      try {
        const stream = await openVoiceStream(() => !signal.aborted);
        const capture = captureVoice(stream, signal, vendor, setLevels, setElapsedSec);
        run.requesting = false;
        run.finish = capture.finish;
        setActivity({ draftKey, phase: "recording" });
        const clip = await capture.result;
        if (signal.aborted) return;
        if (!clip || !clip.blob.size) {
          cancel();
          latest.current.onNotice?.(clip ? "No audio recorded." : "No speech detected.");
          return;
        }
        const context =
          latest.current.draftKey === draftKey ? latest.current.context?.() : undefined;
        void transcribe(
          { ...clip, draftKey, contextWs, note, vendor, context, sendRevision: run.sendRevision },
          run,
        );
      } catch (error) {
        if (signal.aborted) return;
        cancel();
        setError({
          draftKey,
          contextWs,
          message: run.finish ? "Recording stopped unexpectedly." : describeMicError(error),
        });
      }
    })();
  }, [
    disabled,
    onBeforeStart,
    draftKey,
    contextWs,
    note,
    cancel,
    dismissError,
    transcribe,
    failedClip,
    onNotice,
  ]);

  const retry = useCallback(() => {
    if (disabled || !failedClip || current.current) return;
    const run = {
      controller: new AbortController(),
      draftKey: failedClip.draftKey,
      contextWs: failedClip.contextWs,
      transcribing: true,
    };
    current.current = run;
    void transcribe(failedClip, run);
  }, [disabled, failedClip, transcribe]);

  useLayoutEffect(() => {
    const run = current.current;
    if (run && !workspaces.some((w) => w.id === run.contextWs)) cancel();
    else if (run && !run.transcribing) {
      if (run.requesting && run.draftKey !== draftKey) cancel();
      else finishVoiceOnSwitch(run, draftKey);
    }
    if (error && !workspaces.some((w) => w.id === error.contextWs)) dismissError();
  }, [draftKey, workspaces, error, cancel, dismissError]);

  useLayoutEffect(() => {
    if (phase !== "recording") return;
    // Starting the recorder blurs the composer, so the second press lands on body.
    const stop = (event: KeyboardEvent) => {
      if (
        event.target !== document.body ||
        event.defaultPrevented ||
        event.isComposing ||
        !event.ctrlKey ||
        !event.shiftKey ||
        event.altKey ||
        event.metaKey ||
        event.code !== "Semicolon" ||
        document.querySelector('[aria-modal="true"], dialog[open]')
      )
        return;
      event.preventDefault();
      if (!event.repeat) current.current?.finish?.("draft");
    };
    document.addEventListener("keydown", stop);
    return () => document.removeEventListener("keydown", stop);
  }, [phase]);

  useLayoutEffect(() => {
    const releaseMic = () => {
      if (current.current && !current.current.transcribing) cancel();
    };
    const onHidden = () => {
      if (document.visibilityState === "hidden") releaseMic();
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", releaseMic);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", releaseMic);
      cancel();
    };
  }, [cancel]);

  return {
    phase: phase === "requesting" ? "idle" : phase,
    requesting: phase === "requesting",
    finishMode,
    elapsedSec,
    levels,
    error:
      error && (resolveDraftKey?.(error.draftKey) ?? error.draftKey) === draftKey
        ? error.message
        : null,
    canRetry:
      !!failedClip && (resolveDraftKey?.(failedClip.draftKey) ?? failedClip.draftKey) === draftKey,
    pending: Boolean(activity || failedClip),
    start,
    cancel,
    finish: (mode) => {
      const run = current.current;
      if (!run?.finish) return;
      run.sendRevision = sendRevision?.();
      run.finish(allowSend ? mode : "draft");
      run.finish = undefined;
    },
    retry,
    dismissError,
  };
}
