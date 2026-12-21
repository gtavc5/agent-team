import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { VoiceRoutes } from "../../src/server/http/voice";
import { pcmWav } from "../../src/server/http/voice-audio";
import { HostRegistry } from "../../src/session/host";
import { hostPaths } from "../../src/storage/host-paths";
import { yaatLayout } from "../../src/storage/layout";
import { Workspace } from "../../src/workspace/workspace";
import { testDirectory } from "./helpers/temp-directory";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";

// 1 ms mono silence, 16 kHz PCM WAV.
const wav = Buffer.from(
  "UklGRkQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
  "base64",
);

async function loopback(...responses: { status?: number; body: unknown }[]) {
  const base = testDirectory("voice-");
  const env: NodeJS.ProcessEnv = { HOME: base, USERPROFILE: base };
  const pi = hostPaths(env).piAgent;
  mkdirSync(pi, { recursive: true });
  const auth = (data: object) => writeFileSync(join(pi, "auth.json"), JSON.stringify(data));
  const workspace = new Workspace("ws", "Dictation", "Notes", "local", base, new HostRegistry());
  workspace.git = { branch: "feature/voice", ahead: 0, behind: 0, dirty: 0 };
  workspace.setMessages([
    {
      id: "1",
      kind: "agent",
      agentId: "agent",
      status: "done",
      content: "Review `VoiceBar` and src/selection.ts",
      timestamp: 1,
    },
  ]);
  const calls: { url: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
  const capture = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      calls.push({ url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      const response = responses.shift();
      res.writeHead(response?.status ?? (response ? 200 : 500), {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(response?.body));
    });
  });
  const origin = "http://127.0.0.1:" + (await listenOnLoopback(capture));
  onTestFinished(() => closeLoopback(capture));
  const voice = new VoiceRoutes(base, (id) => (id === workspace.id ? workspace : undefined), env, {
    deepseek: origin,
    gemini: origin,
    qwen: origin,
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, origin);
    void voice.handle(req, res, url.pathname, url.searchParams);
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const status = async () =>
    JSON.parse((await loopbackRequest(port, "/api/voice/status")).body.toString()) as unknown;
  const send = (vendor: string, key?: string, duration = 1) =>
    loopbackRequest(port, "/api/transcribe?ws=ws&vendor=" + vendor, {
      method: "POST",
      body: wav,
      headers: {
        "Content-Type": "audio/wav",
        "X-Voice-Duration-Ms": String(duration),
        ...(key && { "X-Voice-Api-Key": key }),
      },
    });
  const { voiceClipsDir: dir } = yaatLayout(base);
  const metadata = () =>
    readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map((file) => readFileSync(join(dir, file), "utf8"));
  return { send, status, env, auth, calls, dir, metadata };
}

test("DeepSeek uses only a host API key, sends raw audio first, and preserves ASR when polish fails", async () => {
  const key = randomUUID(),
    client = randomUUID();
  const acoustic = { body: { text: "voice bar", duration_ms: 1000 } };
  const { send, status, env, auth, calls, metadata } = await loopback(
    acoustic,
    { body: { choices: [{ message: { content: "VoiceBar." } }] } },
    acoustic,
    { status: 503, body: { error: key } },
  );
  auth({ "google-ai-ultra": { type: "oauth", access: randomUUID() } });
  expect(await status()).toEqual({ deepseekReady: false });
  env.DEEPSEEK_API_KEY = randomUUID();
  expect(await status()).toEqual({ deepseekReady: true });
  auth({ deepseek: { type: "api_key", key: "!echo should-not-run" } });
  expect(await status()).toEqual({ deepseekReady: false });
  auth({ deepseek: { type: "api_key", key } });
  expect(await status()).toEqual({ deepseekReady: true });
  expect(JSON.parse((await send("deepseek", client)).body.toString())).toEqual({
    text: "VoiceBar.",
  });
  expect(calls.map((c) => c.url)).toEqual(["/v1/tools/asr", "/v1/chat/completions"]);
  for (const call of calls) {
    expect(call.headers.authorization).toBe("Bearer " + key);
    expect(JSON.stringify(call.headers)).not.toContain(client);
  }
  const upload = await new Response(new Uint8Array(calls[0].body), {
    headers: { "content-type": calls[0].headers["content-type"]! },
  }).formData();
  const file = upload.get("file");
  expect(file).toBeInstanceOf(File);
  expect(Buffer.from(await (file as File).arrayBuffer())).toEqual(wav);
  const polish = calls[1].body.toString();
  for (const term of [
    "deepseek-flash",
    "voice bar",
    "VoiceBar",
    "src/selection.ts",
    "Notes",
    "Dictation",
    "feature/voice",
  ])
    expect(polish).toContain(term);
  expect(JSON.parse((await send("deepseek")).body.toString())).toEqual({ text: "voice bar" });
  const entries = metadata();
  expect(entries.join("")).not.toContain(key);
  expect(JSON.parse(entries[0])).toMatchObject({
    workspaceId: "ws",
    vendor: "deepseek",
    durationMs: 1000,
    rawTranscript: "voice bar",
    finalTranscript: "VoiceBar.",
    error: null,
  });
  const fallback = JSON.parse(entries[1]) as { finalTranscript: string; error: string };
  expect(fallback.finalTranscript).toBe("voice bar");
  expect(fallback.error).toBeTypeOf("string");
});

test("Gemini and Qwen send one audio request each and keep credentials out of URLs, failures and clips", async () => {
  const gemini = randomUUID(),
    qwen = randomUUID();
  const { send, calls, metadata } = await loopback(
    {
      body: {
        candidates: [
          { content: { parts: [{ thought: true, text: "hidden" }, { text: "VoiceBar" }] } },
        ],
      },
    },
    { body: { choices: [{ message: { content: "VoiceBar" } }] } },
    { status: 401, body: { error: gemini } },
    { body: { choices: [{ message: { content: qwen } }] } },
  );
  expect((await send("qwen")).status).toBe(503);
  expect(JSON.parse((await send("gemini", gemini)).body.toString())).toEqual({ text: "VoiceBar" });
  expect(JSON.parse((await send("qwen", qwen)).body.toString())).toEqual({ text: "VoiceBar" });
  expect(calls.map((c) => c.url)).toEqual([
    "/v1beta/models/gemini-3.5-flash-lite:generateContent",
    "/compatible-mode/v1/chat/completions",
  ]);
  expect(calls[0].headers["x-goog-api-key"]).toBe(gemini);
  expect(calls[1].headers.authorization).toBe("Bearer " + qwen);
  expect(calls[1].body.toString()).toContain("qwen3-asr-flash");
  for (const call of calls) {
    expect(call.body.toString()).toContain(wav.toString("base64"));
    expect(call.body.toString()).toContain("VoiceBar");
  }
  for (const [vendor, key] of [
    ["gemini", gemini],
    ["qwen", qwen],
  ]) {
    const failure = await send(vendor, key);
    expect(failure.status).toBeGreaterThanOrEqual(400);
    expect(failure.body.toString()).not.toContain(key);
    expect(metadata().join("")).not.toContain(key);
  }
});

test("failed transcription attempts retain only ten private pairs, ordered by request", async () => {
  const { dir, metadata, send } = await loopback();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "1000000000000-abcd.wav"), wav);
  for (let i = 1; i <= 12; i++) expect((await send("qwen", undefined, i)).status).toBe(503);
  const files = readdirSync(dir);
  expect(files).toHaveLength(20);
  expect(
    metadata().map((entry) => (JSON.parse(entry) as { durationMs: number }).durationMs),
  ).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
  for (const file of files) {
    if (process.platform !== "win32") expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    if (file.endsWith(".json"))
      expect(readFileSync(join(dir, file.replace(".json", ".wav")))).toEqual(wav);
  }
});

test.skipIf(spawnSync("ffmpeg", ["-version"]).error)(
  "the real ffmpeg pipe seals mono PCM WAV headers for Safari and WebM",
  async () => {
    const signal = new AbortController().signal;
    for (const extension of ["m4a", "webm"]) {
      const audio = execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=duration=0.1",
        ...(extension === "m4a"
          ? ["-movflags", "frag_keyframe+empty_moov", "-f", "mp4"]
          : ["-f", "webm"]),
        "pipe:1",
      ]);
      const converted = await pcmWav(audio, extension, 120, signal);
      expect(converted.readUInt32LE(4)).toBe(converted.length - 8);
      expect(converted.readUInt16LE(20)).toBe(1);
      expect(converted.readUInt16LE(22)).toBe(1);
      expect(converted.readUInt32LE(24)).toBe(16000);
      expect(converted.readUInt16LE(34)).toBe(16);
      expect(converted.readUInt32LE(40)).toBe(converted.length - 44);
    }
    await expect(pcmWav(Buffer.from("bad"), "webm", 120, signal)).rejects.toMatchObject({
      status: 422,
    });
  },
);
