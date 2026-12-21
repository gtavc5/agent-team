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

// Speech-grade mono bitrate (~4 KB/s ≈ 240 KB/min): keeps mobile uploads small
// and fast without sacrificing speech-to-text accuracy.
const VOICE_AUDIO_BITS_PER_SECOND = 32_000;

const VOICE_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  channelCount: { ideal: 1 },
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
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
  sendRevision?: number | symbol;
  vendor: VoiceVendor;
  durationMs: number;
  blob: Blob;
  workspaceId: string | null;
  mode: VoiceFinishMode;
}

interface UseVoiceRecorderOptions {
  context?: () => string;
  sendRevision?: () => number | symbol;
  workspaces: readonly { id: string }[];
  workspaceId: string | null;
  disabled?: boolean;
  onBeforeStart?: () => void;
  onTranscript: (text: string, workspaceId: string | null, mode: VoiceFinishMode) => void;
  onNotice?: (message: string) => void;
}

export interface VoiceRecorderController {
  phase: VoicePhase;
  requesting: boolean;
  finishMode: VoiceFinishMode;
  elapsedSec: number;
  level: number;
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

function startMeter(stream: MediaStream, onLevel: (level: number) => void) {
  const AudioCtx = getAudioContextCtor();
  if (!AudioCtx) return;
  let ctx: AudioContext | undefined;
  try {
    ctx = new AudioCtx();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    const timer = setInterval(() => {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += ((sample - 128) / 128) ** 2;
      onLevel(Math.min(1, Math.sqrt(sum / samples.length) * 4.5));
    }, 80);
    return () => {
      clearInterval(timer);
      void ctx?.close().catch(() => {});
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
  onLevel: (level: number) => void,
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
  const meter = startMeter(stream, onLevel);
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
  const result = new Promise<Pick<VoiceClip, "blob" | "durationMs" | "mode">>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      recorder.onstop = recorder.onerror = recorder.ondataavailable = null;
      clearInterval(timer);
      meter?.();
      release();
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
      cleanup();
      resolve({
        blob: new Blob(chunks, {
          type: recorder.mimeType || chunks[0]?.type || preferred || "audio/webm",
        }),
        durationMs: durationMs ?? Math.round(performance.now() - started),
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
    throw new Error(`Add a ${name} API key in # → Voice.`);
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
  if (clip.workspaceId) url.searchParams.set("ws", clip.workspaceId);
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
  clip: Pick<VoiceClip, "mode" | "workspaceId" | "sendRevision">,
  signal: AbortSignal,
  target: Pick<UseVoiceRecorderOptions, "workspaceId" | "workspaces" | "disabled" | "sendRevision">,
) {
  if (signal.aborted || !target.workspaces.some((ws) => ws.id === clip.workspaceId)) return null;
  // A retry or late result cannot authorize sending a different draft or selection.
  const active =
    !target.disabled &&
    target.workspaceId === clip.workspaceId &&
    clip.sendRevision === target.sendRevision?.();
  return { workspaceId: clip.workspaceId, mode: active ? clip.mode : ("draft" as const) };
}

interface VoiceRun {
  controller: AbortController;
  workspaceId: string | null;
  transcribing: boolean;
  sendRevision?: number | symbol;
  finish?: (mode: VoiceFinishMode) => void;
}

interface VoiceActivity {
  workspaceId: string | null;
  phase: "requesting" | "recording" | "transcribing";
}

export function voicePhase(activity: VoiceActivity | null, workspaceId: string | null) {
  return activity?.workspaceId === workspaceId ? activity.phase : "idle";
}

export function useVoiceRecorder({
  context,
  workspaces,
  workspaceId,
  disabled = false,
  sendRevision,
  onBeforeStart,
  onTranscript,
  onNotice,
}: UseVoiceRecorderOptions): VoiceRecorderController {
  const [activity, setActivity] = useState<VoiceActivity | null>(null);
  const phase = voicePhase(activity, workspaceId);
  const [finishMode, setFinishMode] = useState<VoiceFinishMode>("draft");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [failedClip, setFailedClip] = useState<VoiceClip | null>(null);
  const current = useRef<VoiceRun | null>(null);
  const latest = useRef({
    context,
    onTranscript,
    onNotice,
    workspaceId,
    workspaces,
    disabled,
    sendRevision,
  });
  useLayoutEffect(() => {
    latest.current = {
      context,
      onTranscript,
      onNotice,
      workspaceId,
      workspaces,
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
    setLevel(0);
  }, []);

  const transcribe = useCallback(
    async (clip: VoiceClip, run: VoiceRun) => {
      run.transcribing = true;
      setActivity({ workspaceId: clip.workspaceId, phase: "transcribing" });
      setFinishMode(clip.mode);
      dismissError();
      const { signal } = run.controller;
      let text: string;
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
      } catch (error) {
        if (signal.aborted) return;
        setFailedClip(clip);
        setError(
          error instanceof Error && !(error instanceof TypeError)
            ? error.message
            : "Transcription failed.",
        );
        return;
      } finally {
        if (!signal.aborted) {
          current.current = null;
          setActivity(null);
        }
      }
      const destination = voiceDestination(clip, signal, latest.current);
      if (!destination) return;
      if (!text) {
        latest.current.onNotice?.("No speech detected.");
        return;
      }
      latest.current.onTranscript(text, destination.workspaceId, destination.mode);
    },
    [dismissError],
  );

  const start = useCallback(() => {
    if (disabled || current.current?.workspaceId === workspaceId) return;
    if (current.current || (failedClip && failedClip.workspaceId !== workspaceId)) {
      onNotice?.("Finish or dismiss the voice clip in the other session first.");
      return;
    }
    let vendor: VoiceVendor;
    try {
      vendor = voiceVendor();
      voiceKey(vendor);
    } catch (err) {
      setError(
        err instanceof DOMException ? "Could not access browser storage." : (err as Error).message,
      );
      return;
    }
    const unsupported = voiceSupportError();
    if (unsupported) {
      setError(unsupported);
      return;
    }
    onBeforeStart?.();
    const run: VoiceRun = { controller: new AbortController(), workspaceId, transcribing: false };
    current.current = run;
    const { signal } = run.controller;
    setActivity({ workspaceId, phase: "requesting" });
    dismissError();
    setElapsedSec(0);
    setLevel(0);
    setFinishMode("draft");

    void (async () => {
      try {
        const stream = await openVoiceStream(() => !signal.aborted);
        const capture = captureVoice(stream, signal, vendor, setLevel, setElapsedSec);
        run.finish = capture.finish;
        setActivity({ workspaceId, phase: "recording" });
        const clip = await capture.result;
        if (signal.aborted) return;
        if (!clip.blob.size) {
          cancel();
          latest.current.onNotice?.("No audio recorded.");
          return;
        }
        const context =
          latest.current.workspaceId === workspaceId ? latest.current.context?.() : undefined;
        void transcribe(
          { ...clip, workspaceId, vendor, context, sendRevision: run.sendRevision },
          run,
        );
      } catch (error) {
        if (signal.aborted) return;
        cancel();
        setError(run.finish ? "Recording stopped unexpectedly." : describeMicError(error));
      }
    })();
  }, [
    disabled,
    onBeforeStart,
    workspaceId,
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
      workspaceId: failedClip.workspaceId,
      transcribing: true,
    };
    current.current = run;
    void transcribe(failedClip, run);
  }, [disabled, failedClip, transcribe]);

  useLayoutEffect(() => {
    const run = current.current;
    if (
      run &&
      ((!run.transcribing && run.workspaceId !== workspaceId) ||
        (run.workspaceId && !workspaces.some((w) => w.id === run.workspaceId)))
    )
      cancel();
    if (failedClip?.workspaceId && !workspaces.some((w) => w.id === failedClip.workspaceId))
      dismissError();
  }, [workspaceId, workspaces, failedClip, cancel, dismissError]);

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
    level,
    error: failedClip && failedClip.workspaceId !== workspaceId ? null : error,
    canRetry: failedClip?.workspaceId === workspaceId,
    pending: Boolean(activity || failedClip),
    start,
    cancel,
    finish: (mode) => {
      const run = current.current;
      if (!run?.finish) return;
      run.sendRevision = sendRevision?.();
      run.finish(mode);
      run.finish = undefined;
    },
    retry,
    dismissError,
  };
}
