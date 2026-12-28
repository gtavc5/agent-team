import { spawn } from "node:child_process";
import { hiddenConsoleOptions } from "../../storage/hidden-console";

export class VoiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const audioExtensions = new Map([
  ["audio/webm", "webm"],
  ["audio/mp4", "m4a"],
  ["audio/m4a", "m4a"],
  ["audio/ogg", "ogg"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
]);

// Explicit demuxers and pipe-only input prevent an uploaded playlist or
// container from redirecting ffmpeg to network resources or local files.
// Omit -xerror: iOS WebKit WebM Opus clips emit non-monotonic negative
// pre-skip DTS on opening packets, which ffmpeg fixes up cleanly unless
// -xerror aborts muxing.
export function pcmWav(audio: Buffer, extension: string, maxSeconds: number, signal: AbortSignal) {
  return new Promise<Buffer>((resolve, reject) => {
    signal.throwIfAborted();
    const ffmpeg = spawn(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-protocol_whitelist",
        "pipe",
        "-f",
        extension === "m4a" ? "mov" : "webm",
        "-i",
        "pipe:0",
        "-map",
        "0:a:0",
        "-map_metadata",
        "-1",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        "-bitexact",
        "-f",
        "wav",
        "pipe:1",
      ],
      {
        signal,
        timeout: 15_000,
        killSignal: "SIGKILL",
        ...hiddenConsoleOptions,
        stdio: ["pipe", "pipe", "ignore"],
        env: { PATH: process.env.PATH },
      },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    const failed = new VoiceError(
      422,
      "Could not convert the recording. Check ffmpeg or record again.",
    );
    ffmpeg.on("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "ENOENT"
          ? new VoiceError(503, "Install ffmpeg on the server to convert this recording.")
          : failed,
      );
    });
    ffmpeg.stdin.on("error", () => reject(failed));
    ffmpeg.stdout.on("error", () => reject(failed));
    ffmpeg.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 44 + maxSeconds * 32000) {
        ffmpeg.kill("SIGKILL");
        reject(new VoiceError(413, `Record at most ${maxSeconds} seconds for this provider.`));
      } else chunks.push(chunk);
    });
    ffmpeg.on("close", (code) => {
      if (code !== 0 || size <= 44) return reject(failed);
      // A non-seekable WAV muxer leaves unknown chunk lengths. With
      // -bitexact we have a canonical 44-byte PCM header and can seal both.
      const wav = Buffer.concat(chunks);
      if (wav.toString("ascii", 36, 40) !== "data") return reject(failed);
      wav.writeUInt32LE(size - 8, 4);
      wav.writeUInt32LE(size - 44, 40);
      resolve(wav);
    });
    ffmpeg.stdin.end(audio);
  });
}
