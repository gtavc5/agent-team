import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { loadConfig } from "../../src/config/config";
import { VoiceRoutes } from "../../src/server/http/voice";
import { pcmWav } from "../../src/server/http/voice-audio";
import { HostRegistry, LocalHost } from "../../src/session/host";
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

async function loopback(...responses: ({ status?: number; body: unknown } | null)[]) {
  const base = testDirectory("voice-");
  const env: NodeJS.ProcessEnv = { HOME: base, USERPROFILE: base };
  const pi = hostPaths(env).piAgent;
  mkdirSync(pi, { recursive: true });
  const auth = (data: object) => writeFileSync(join(pi, "auth.json"), JSON.stringify(data));
  const hosts = new HostRegistry();
  const workspace = new Workspace("ws", "Dictation", "Notes", "local", base, hosts);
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
      if (response === null) return;
      res.writeHead(response?.status ?? (response ? 200 : 500), {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(response?.body));
    });
  });
  const origin = "http://127.0.0.1:" + (await listenOnLoopback(capture));
  onTestFinished(() => {
    capture.closeAllConnections();
    return closeLoopback(capture);
  });
  let settings: ReturnType<typeof loadConfig>["voice"];
  function configure(toml: string) {
    writeFileSync(yaatLayout(base).configFile, toml);
    settings = loadConfig(base).voice;
  }
  const voice = new VoiceRoutes(
    base,
    (id) => (id === workspace.id ? workspace : undefined),
    () => ({ name: "Team Notes", presets: ["CustomPreset"], ...settings }),
    env,
    {
      deepseek: origin,
      gemini: origin,
      qwen: origin,
    },
  );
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
  return {
    configure,
    send,
    status,
    env,
    auth,
    calls,
    dir,
    metadata,
    capture,
    port,
    workspace,
    hosts,
  };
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
  const { messages } = JSON.parse(polish) as { messages: { content: string }[] };
  expect(messages[0].content).toMatch(/stutter|filler/i);
  const payload = JSON.parse(messages[1].content) as { context: string; transcript: string };
  expect(payload.context).toContain("CustomPreset");
  expect(payload.transcript).toBe(acoustic.body.text);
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
  expect(JSON.parse((await send("deepseek")).body.toString())).toEqual({
    text: "voice bar",
    degraded: true,
  });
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
  expect(JSON.parse((await send("qwen", qwen)).body.toString())).toEqual({
    text: "VoiceBar",
    degraded: true,
  });
  expect(calls.map((c) => c.url)).toEqual([
    "/v1beta/models/gemini-3.8-flash:generateContent",
    "/compatible-mode/v1/chat/completions",
  ]);
  expect(JSON.parse(calls[0].body.toString())).toMatchObject({
    generationConfig: { thinkingConfig: { thinkingLevel: "low" } },
  });
  expect(calls[0].headers["x-goog-api-key"]).toBe(gemini);
  expect(calls[1].headers.authorization).toBe("Bearer " + qwen);
  expect(calls[1].body.toString()).toContain("qwen3-asr-flash");
  expect(calls[1].body.toString()).not.toContain("Recent:");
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

test("voice resolves Pi models.json keys without running commands or bypassing broken references", async () => {
  const { env, status, calls, send } = await loopback();
  const setKey = (apiKey: string) =>
    writeFileSync(
      join(hostPaths(env).piAgent, "models.json"),
      `{ // configured provider
      "providers":{"deepseek":{"apiKey":${JSON.stringify(apiKey)},},},
    }`,
    );
  env.DEEPSEEK_API_KEY = randomUUID();
  writeFileSync(
    join(hostPaths(env).piAgent, "models.json"),
    JSON.stringify({
      providers: {
        deepseek: { apiKey: randomUUID(), baseUrl: "https://gateway.example.invalid/v1" },
      },
    }),
  );
  expect(await status()).toEqual({ deepseekReady: false });
  expect((await send("deepseek")).status).toBe(503);
  expect(calls).toHaveLength(0);
  setKey("!echo ignored");
  expect(await status()).toEqual({ deepseekReady: false });
  setKey("${VOICE_KEY}");
  expect(await status()).toEqual({ deepseekReady: false });
  env.VOICE_KEY = randomUUID();
  expect(await status()).toEqual({ deepseekReady: true });
  await send("deepseek");
  expect(calls[0].headers.authorization).toBe("Bearer " + env.VOICE_KEY);
});

test("dictation sends structured vocabulary and bounded recent turns, redacting before upload and archival", async () => {
  const { port, hosts, workspace, calls, metadata } = await loopback();
  const host = new LocalHost("local", "Local");
  hosts.register(host);
  onTestFinished(async () => {
    await workspace.dispose();
    await host.close();
  });
  workspace.addAgent("Reader", "gpt-6-astra", "R", "#444", { backend: "codex" });
  const row = workspace.messages[0];
  const secret = randomUUID();
  const privateTerms = ["sk-", "AIza", "ghp_", "github_pat_", "xoxb-", "eyJ0.e30.", "Bearer "]
    .map((prefix) => prefix + secret)
    .join(" ");
  workspace.setMessages([
    { ...row, content: "BeforeClear" },
    { ...row, id: "2", kind: "system", systemKind: "context_cleared", content: "clear" },
    {
      ...row,
      id: "3",
      kind: "user",
      content:
        "SharedVocabulary snapshot-2026-12-22.json f9c472e6-427a-4650-ad48-e87c1962b4cf " +
        privateTerms,
    },
    { ...row, id: "old", content: Array.from({ length: 20 }, (_, i) => "OldKey" + i).join(" ") },
    {
      ...row,
      id: "4",
      content:
        "Your Current Other /tmp/tempShot/photo.png `毛玻璃` “AI工具” " +
        "`KB` `0600` ".repeat(20) +
        "Laffey VoiceBar issue worktree",
    },
  ]);
  const upload = async (excerpt: string) =>
    loopbackRequest(port, "/api/transcribe?ws=ws&vendor=gemini", {
      method: "POST",
      body: wav,
      headers: {
        "Content-Type": "audio/wav",
        "X-Voice-Api-Key": randomUUID(),
        "X-Voice-Context": excerpt,
      },
    });
  await upload(Buffer.from("笔记\nClaude Bearer " + secret).toString("base64"));
  const request = JSON.parse(calls[0].body.toString()) as {
    contents: { parts: { text: string }[] }[];
    systemInstruction: { parts: { text: string }[] };
  };
  const context = request.contents[0].parts[1].text;
  expect(JSON.parse(metadata()[0])).toMatchObject({ context });
  expect(context).not.toContain(secret);
  expect(context).not.toContain("BeforeClear");
  expect(context).toContain("笔记 Claude");
  expect(context).toContain("Team Notes");
  expect(context).toContain("SharedVocabulary");
  expect(context).toMatch(
    /Agents: Reader[\s\S]+Presets: CustomPreset[\s\S]+Codex[\s\S]+Terms: .*Laffey/,
  );
  const termsLine = context.match(/Terms:.*/)?.[0] ?? "";
  expect(termsLine).toContain("毛玻璃");
  expect(termsLine).toContain("AI工具");
  expect(termsLine).not.toMatch(/Your|Current|Other|tempShot/);
  expect(termsLine).toContain("issue");
  expect(termsLine).toContain("worktree");
  expect(termsLine).not.toMatch(/KB|0600|snapshot-2026|f9c472e6/);
  expect(request.systemInstruction.parts[0].text).toMatch(/stutter|filler/i);
  for (const invalid of ["invalid!", Buffer.from("x".repeat(1537)).toString("base64")]) {
    await upload(invalid);
    expect(calls.at(-1)!.body.toString()).not.toContain("Draft:");
  }
});

test("DeepSeek gets deeper head+tail history while Gemini stays compact at 4 turns", async () => {
  const key = randomUUID();
  const { send, auth, calls, workspace } = await loopback(
    { body: { text: "issue", duration_ms: 500 } },
    { body: { choices: [{ message: { content: "issue" } }] } },
    { body: { candidates: [{ content: { parts: [{ text: "issue" }] } }] } },
  );
  auth({ deepseek: { type: "api_key", key } });
  const baseMsg = workspace.messages[0];
  workspace.setMessages(
    Array.from({ length: 10 }, (_, idx) => ({
      ...baseMsg,
      id: `m${idx}`,
      content: `HEAD_MARKER_${idx} ` + "filler ".repeat(80) + `TAIL_MARKER_${idx}`,
      timestamp: idx + 1,
    })),
  );
  await send("deepseek");
  await send("gemini", randomUUID());

  const dsBody = JSON.parse(calls[1].body.toString()) as {
    messages: { content: string }[];
  };
  const dsPayload = JSON.parse(dsBody.messages[1].content) as { context: string };
  expect(dsBody.messages[0].content).toContain("严禁翻译");
  expect(dsPayload.context).toContain("HEAD_MARKER_0");
  expect(dsPayload.context).toContain("TAIL_MARKER_0");
  expect(dsPayload.context).toContain("HEAD_MARKER_9");
  expect(dsPayload.context).toContain("TAIL_MARKER_9");

  const gemBody = JSON.parse(calls[2].body.toString()) as {
    contents: { parts: { text: string }[] }[];
  };
  const gemContext = gemBody.contents[0].parts[1].text;
  expect(gemContext).not.toContain("TAIL_MARKER_5");
  expect(gemContext).toContain("TAIL_MARKER_6");
  expect(gemContext).toContain("TAIL_MARKER_9");
});

test("disconnecting after upload closes the in-flight provider request", async () => {
  const { port, capture, metadata } = await loopback(null);
  const controller = new AbortController();
  const incoming = once(capture, "request");
  const sent = fetch(`http://127.0.0.1:${port}/api/transcribe?ws=ws&vendor=qwen`, {
    method: "POST",
    body: new Uint8Array(wav),
    headers: { "Content-Type": "audio/wav", "X-Voice-Api-Key": randomUUID() },
    signal: controller.signal,
  });
  const [, response] = (await incoming) as [unknown, ServerResponse];
  const closed = once(response, "close", { signal: AbortSignal.timeout(2000) });
  controller.abort();
  await expect(sent).rejects.toMatchObject({ name: "AbortError" });
  await closed;
  expect(response.writableEnded).toBe(false);
  await expect.poll(() => metadata().length).toBe(1);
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
    const { port, env, calls } = await loopback();
    env.DEEPSEEK_API_KEY = randomUUID();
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
      const mime = extension === "m4a" ? "audio/mp4" : "audio/webm";
      for (const vendor of ["deepseek", "gemini", "qwen"]) {
        await loopbackRequest(port, "/api/transcribe?ws=ws&vendor=" + vendor, {
          method: "POST",
          headers: { "Content-Type": mime, "X-Voice-Api-Key": randomUUID() },
          body: audio,
        });
      }
      const [deepseek, gemini, qwen] = calls.splice(0);
      const form = await new Response(new Uint8Array(deepseek.body), {
        headers: { "content-type": deepseek.headers["content-type"]! },
      }).formData();
      const file = form.get("file") as File;
      expect(file.type).toBe("audio/wav");
      const converted = Buffer.from(await file.arrayBuffer());
      const mimeType = extension === "m4a" ? "audio/wav" : mime;
      const data = (extension === "m4a" ? converted : audio).toString("base64");
      const body = JSON.parse(gemini.body.toString()) as {
        contents: { parts: { inlineData: unknown }[] }[];
      };
      expect(body.contents[0].parts[0].inlineData).toEqual({ mimeType, data });
      expect(qwen.body.toString()).toContain(`data:${mimeType};base64,${data}`);
      expect(converted.readUInt32LE(4)).toBe(converted.length - 8);
      expect(converted.readUInt16LE(20)).toBe(1);
      expect(converted.readUInt16LE(22)).toBe(1);
      expect(converted.readUInt32LE(24)).toBe(16000);
      expect(converted.readUInt16LE(34)).toBe(16);
      expect(converted.readUInt32LE(40)).toBe(converted.length - 44);
    }
    // iOS WebKit MediaRecorder emits Opus WebM whose opening packets share
    // pts/dts=0 with pre-skip, triggering benign non-monotonic negative DTS
    // during 16 kHz resampling (fatal under -xerror).
    const opusWebm = execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=duration=0.1",
      "-c:a",
      "libopus",
      "-f",
      "webm",
      "pipe:1",
    ]);
    const webkitLikeWebm = execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "webm",
        "-i",
        "pipe:0",
        "-c:a",
        "copy",
        "-bsf:a",
        "setts=pts='if(lt(N,3),0,PTS)':dts='if(lt(N,3),0,DTS)'",
        "-f",
        "webm",
        "pipe:1",
      ],
      { input: opusWebm },
    );
    const webkitWav = await pcmWav(webkitLikeWebm, "webm", 120, signal);
    expect(webkitWav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(webkitWav.toString("ascii", 36, 40)).toBe("data");
    expect(webkitWav.readUInt32LE(4)).toBe(webkitWav.length - 8);
    expect(webkitWav.readUInt16LE(20)).toBe(1);
    expect(webkitWav.readUInt16LE(22)).toBe(1);
    expect(webkitWav.readUInt32LE(24)).toBe(16000);
    expect(webkitWav.readUInt16LE(34)).toBe(16);
    expect(webkitWav.readUInt32LE(40)).toBe(webkitWav.length - 44);
    await expect(pcmWav(Buffer.from("bad"), "webm", 120, signal)).rejects.toMatchObject({
      status: 422,
    });
  },
);

test("empty ASR returns 422 and confirmations bypass proofreading", async () => {
  const { send, env, calls } = await loopback(
    { body: null },
    { body: { text: null } },
    { body: { text: "做吧。" } },
  );
  env.DEEPSEEK_API_KEY = randomUUID();
  for (let i = 0; i < 2; i++) {
    const response = await send("deepseek");
    expect(response.status).toBe(422);
    expect(JSON.parse(response.body.toString())).toEqual({ error: "No usable speech detected." });
  }
  expect(JSON.parse((await send("deepseek")).body.toString())).toEqual({ text: "做吧。" });
  expect(calls.map((c) => c.url)).toEqual(Array(3).fill("/v1/tools/asr"));
});

test("Qwen uses the host proofreader and demotes answers and expansions", async () => {
  const completion = (content: string) => ({ body: { choices: [{ message: { content } }] } });
  const raw = "帮我检查这个问题";
  const { send, env, calls } = await loopback(
    ...["好的，我来检查", "不相关的内容".repeat(4), "帮我检查这个问题。"].flatMap((text) => [
      completion(raw),
      completion(text),
    ]),
  );
  env.DEEPSEEK_API_KEY = randomUUID();
  const dictate = async () =>
    JSON.parse((await send("qwen", randomUUID())).body.toString()) as unknown;
  expect(await dictate()).toEqual({ text: raw, degraded: true });
  expect(await dictate()).toEqual({ text: raw, degraded: true });
  expect(await dictate()).toEqual({ text: raw + "。" });
  expect(calls[1].headers.authorization).toBe("Bearer " + env.DEEPSEEK_API_KEY);
  expect(calls[1].body.toString()).toContain("Recent:");
});

test("voice config adds vocabulary and replaces whole terms once", async () => {
  const { configure, send, calls } = await loopback({
    body: { choices: [{ message: { content: "说AOMA和双科儿，XAOMA AOMA2" } }] },
  });
  configure(`[voice]
 vocabulary=["独立词条"]
 replacements={"AOMA"="Alma","Alma"="Other","双科儿"="Shorekeeper"}`);
  expect(JSON.parse((await send("qwen", randomUUID())).body.toString())).toEqual({
    text: "说Alma和Shorekeeper，XAOMA AOMA2",
    degraded: true,
  });
  expect(calls[0].body.toString()).toContain("独立词条");
});
