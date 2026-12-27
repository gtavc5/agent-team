// npx tsx scripts/dev/eval-voice.ts --stage=proofread|e2e [--dry-run]
// Paid DeepSeek requests, sequential. Sends saved context with text or audio.
// No archive writes. Keep transcripts and provider errors out of console output.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../../service/src/config/config";
import { proofread, replaceTerms, transcribe } from "../../service/src/server/http/voice";
import { VoiceError } from "../../service/src/server/http/voice-audio";
import { deepSeekVoiceKey } from "../../service/src/session/pi-web-research";
import { hostPaths } from "../../service/src/storage/host-paths";
import { resolveInstanceDir } from "../../service/src/storage/layout";

async function main() {
  const {
    values: { stage, "dry-run": dry },
  } = parseArgs({ options: { stage: { type: "string" }, "dry-run": { type: "boolean" } } });
  if (stage !== "proofread" && stage !== "e2e")
    throw new Error("Specify --stage=proofread or --stage=e2e");
  const base = resolveInstanceDir(undefined, homedir());
  const dir = join(base, "benchmarks", "voice-clips");
  const key = dry ? "" : deepSeekVoiceKey(hostPaths(process.env).piAgent, process.env);
  if (!dry && !key) throw new Error("DeepSeek API key required");
  const voice = loadConfig(base).voice;
  const files = readdirSync(dir);
  const signal = new AbortController().signal;
  const traps = ["Pixel 9", "Kimi", "黑链"];
  for (const file of files.filter((f) => f.endsWith(".json")).sort()) {
    const { context, rawTranscript } = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
      context: string;
      rawTranscript: string | null;
    };
    const id = file.slice(0, -5);
    const clip = files.find((f) => f.startsWith(id + ".") && /\.(webm|wav|ogg|m4a)$/.test(f));
    if (!clip) throw new Error("Missing benchmark audio");
    const audio = readFileSync(join(dir, clip));
    if (stage === "proofread" && !rawTranscript) {
      console.log(id, "no transcript");
      continue;
    }
    if (dry) {
      console.log(id, stage, audio.length, "bytes");
      continue;
    }
    const start = Date.now();
    try {
      const prompt = [context, voice?.vocabulary?.join(", ")].filter(Boolean).join("\n");
      const result =
        stage === "proofread"
          ? await proofread(rawTranscript!, prompt, key!, signal)
          : await transcribe("deepseek", key!, audio, clip.slice(id.length + 1), prompt, signal);
      const text = replaceTerms(result.finalTranscript, voice?.replacements);
      const gained = ["YAAT", "Alma", "毛玻璃", "homelab", "Needs you", "chats"].filter(
        (term) => !result.rawTranscript.includes(term) && text.includes(term),
      );
      const lost = traps.filter(
        (term) => result.rawTranscript.includes(term) && !text.includes(term),
      );
      const degraded = "error" in result && !!result.error;
      console.log(id, Date.now() - start, { gained, lost, degraded });
      if (lost.length || degraded) process.exitCode = 1;
    } catch (error) {
      const silent = error instanceof VoiceError && error.status === 422;
      console.log(id, Date.now() - start, silent ? "no speech" : "failed");
      if (!silent || rawTranscript) process.exitCode = 1;
    }
  }
}
void main();
