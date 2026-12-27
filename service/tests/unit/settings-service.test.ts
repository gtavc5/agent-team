import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/config";
import { convertOpenAiToMmspRequest, handleMmspBridgeRequest } from "../../src/server/mmsp-bridge";
import {
  MMSP_BASE_URL_HEADER,
  probeProviderModels,
  readSettingsSnapshot,
  resolveMmspProviderConfig,
  SettingsValidationError,
  writeSettingsUpdate,
} from "../../src/server/settings-service";
import { testDirectory } from "./helpers/temp-directory";

describe("settings-service", () => {
  it("reads and writes providers, presets, projects, and proxy while preserving secrets and extra config", () => {
    const dir = testDirectory("settings-svc-");
    const baseDir = path.join(dir, "instance");
    const webDir = path.join(dir, "web");
    const piAgentDir = path.join(dir, "pi-agent");
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(path.join(webDir, "avatars"), { recursive: true });
    fs.mkdirSync(piAgentDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, "avatars", "claude.jpg"), "img");

    fs.writeFileSync(
      path.join(baseDir, "config.toml"),
      [
        "[user]",
        'name = "Tester"',
        'avatar = "avatars/header.jpg"',
        'language = "zh-CN"',
        "",
        "[projects]",
        'model = "workbuddy/cn:deepseek-v4-pro"',
        'effort = "high"',
        "",
        "[[agent_presets]]",
        'name = "Claude"',
        'avatar = "avatars/claude.jpg"',
        'color = "#e07a5f"',
        'model = "workbuddy/cn:deepseek-v4-pro"',
        'effort = "high"',
        "",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(piAgentDir, "models.json"),
      JSON.stringify(
        {
          $schema: "https://pi.dev/schemas/models.schema.json",
          providers: {
            workbuddy: {
              name: "WorkBuddy2API",
              baseUrl: "http://121.40.75.71:7863/v1",
              apiKey: "sk-secret-key-123456",
              api: "openai-completions",
              authHeader: true,
              models: [
                {
                  id: "cn:deepseek-v4-pro",
                  name: "DeepSeek-V4-Pro",
                  reasoning: true,
                  input: ["text", "image"],
                  contextWindow: 1000000,
                  maxTokens: 128000,
                  customField: "preserved",
                },
              ],
            },
          },
        },
        null,
        2,
      ),
    );

    const snap = readSettingsSnapshot(baseDir, webDir, piAgentDir);
    expect(snap.providers).toHaveLength(1);
    expect(snap.providers[0].id).toBe("workbuddy");
    expect(snap.providers[0].hasApiKey).toBe(true);
    expect(snap.providers[0].apiKeyMasked).toBe("sk-s••••3456");
    expect(snap.providers[0].apiKey).toBeUndefined();
    expect(snap.providers[0].models[0]).toEqual({
      id: "cn:deepseek-v4-pro",
      name: "DeepSeek-V4-Pro",
      reasoning: true,
      vision: true,
      contextWindow: 1000000,
      maxTokens: 128000,
    });
    expect(snap.availableAvatars).toContain("avatars/claude.jpg");

    // Update without resending apiKey -> existing apiKey & customField preserved
    writeSettingsUpdate(
      baseDir,
      {
        providers: [
          {
            ...snap.providers[0],
            apiKey: "",
            models: [
              ...snap.providers[0].models,
              {
                id: "cn:kimi-k3",
                name: "Kimi-K3",
                reasoning: false,
                vision: false,
                contextWindow: 256000,
                maxTokens: 32000,
              },
            ],
          },
        ],
        projects: {
          model: "workbuddy/cn:kimi-k3",
          effort: "medium",
        },
        pi: {
          offline: true,
        },
        proxy: {
          http_proxy: "http://127.0.0.1:7890",
          https_proxy: "",
          no_proxy: "localhost,127.0.0.1",
        },
        presets: [
          {
            name: "Kimi",
            avatar: "avatars/claude.jpg",
            color: "#6b9eff",
            model: "workbuddy/cn:kimi-k3",
            effort: "medium",
            when_to_use: "General coding",
          },
        ],
      },
      piAgentDir,
    );

    const savedModels = JSON.parse(
      fs.readFileSync(path.join(piAgentDir, "models.json"), "utf8"),
    ) as {
      providers: Record<string, { apiKey: string; models: Array<Record<string, unknown>> }>;
    };
    expect(savedModels.providers.workbuddy.apiKey).toBe("sk-secret-key-123456");
    expect(savedModels.providers.workbuddy.models).toHaveLength(2);
    expect(savedModels.providers.workbuddy.models[0].customField).toBe("preserved");
    expect(savedModels.providers.workbuddy.models[1].input).toEqual(["text"]);

    const loaded = loadConfig(baseDir);
    expect(loaded.user.name).toBe("Tester");
    expect(loaded.user.language).toBe("zh-CN");
    expect(loaded.projects.model).toBe("workbuddy/cn:kimi-k3");
    expect(loaded.projects.effort).toBe("medium");
    expect(loaded.pi.offline).toBe(true);
    expect(loaded.server.proxy?.http_proxy).toBe("http://127.0.0.1:7890");
    expect(loaded.presets[0].name).toBe("Kimi");
  });

  it("rejects invalid provider URLs or empty presets", () => {
    const dir = testDirectory("settings-invalid-");
    const baseDir = path.join(dir, "instance");
    const piAgentDir = path.join(dir, "pi-agent");
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, "config.toml"), "");

    expect(() =>
      writeSettingsUpdate(
        baseDir,
        {
          providers: [
            {
              id: "bad provider id",
              name: "Bad",
              baseUrl: "http://127.0.0.1:8000/v1",
              api: "openai-completions",
              authHeader: true,
              hasApiKey: false,
              apiKeyMasked: "",
              models: [],
            },
          ],
          projects: { model: "", effort: "" },
          pi: { offline: true },
          proxy: { http_proxy: "", https_proxy: "", no_proxy: "" },
          presets: [
            {
              name: "Claude",
              avatar: "avatars/claude.jpg",
              color: "#fff",
              model: "",
              effort: "",
              when_to_use: "",
            },
          ],
        },
        piAgentDir,
      ),
    ).toThrow(SettingsValidationError);
  });

  it("persists mmsp providers as local openai-completions bridge URLs and restores mmsp in snapshot", () => {
    const dir = testDirectory("settings-mmsp-");
    const baseDir = path.join(dir, "instance");
    const webDir = path.join(dir, "web");
    const piAgentDir = path.join(dir, "pi-agent");
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(piAgentDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, "config.toml"), "");

    writeSettingsUpdate(
      baseDir,
      {
        providers: [
          {
            id: "penguin-go",
            name: "Penguin Go",
            baseUrl: "https://go.penguin.ooo/api/v1/",
            api: "mmsp",
            authHeader: true,
            hasApiKey: false,
            apiKeyMasked: "",
            apiKey: "pg-secret-token-9999",
            models: [
              {
                id: "claude-4.5-sonnet",
                name: "Claude 4.5 Sonnet",
                reasoning: true,
                vision: true,
                contextWindow: 200000,
                maxTokens: 16384,
              },
            ],
          },
        ],
        projects: { model: "penguin-go/claude-4.5-sonnet", effort: "high" },
        pi: { offline: true },
        proxy: { http_proxy: "", https_proxy: "", no_proxy: "" },
        presets: [
          {
            name: "Penguin",
            avatar: "avatars/claude.jpg",
            color: "#6b9eff",
            model: "penguin-go/claude-4.5-sonnet",
            effort: "high",
            when_to_use: "",
          },
        ],
      },
      piAgentDir,
    );

    const savedModels = JSON.parse(
      fs.readFileSync(path.join(piAgentDir, "models.json"), "utf8"),
    ) as {
      providers: Record<
        string,
        {
          api: string;
          baseUrl: string;
          apiKey: string;
          headers?: Record<string, string>;
          models: Array<Record<string, unknown>>;
        }
      >;
    };

    expect(savedModels.providers["penguin-go"].api).toBe("openai-completions");
    expect(savedModels.providers["penguin-go"].baseUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/api\/mmsp\/penguin-go\/v1$/,
    );
    expect(savedModels.providers["penguin-go"].headers?.[MMSP_BASE_URL_HEADER]).toBe(
      "https://go.penguin.ooo/api/v1",
    );

    const resolved = resolveMmspProviderConfig("penguin-go", baseDir, piAgentDir);
    expect(resolved).toEqual({
      upstreamBaseUrl: "https://go.penguin.ooo/api/v1",
      apiKey: "pg-secret-token-9999",
    });

    const snap = readSettingsSnapshot(baseDir, webDir, piAgentDir);
    expect(snap.providers).toHaveLength(1);
    expect(snap.providers[0].id).toBe("penguin-go");
    expect(snap.providers[0].api).toBe("mmsp");
    expect(snap.providers[0].baseUrl).toBe("https://go.penguin.ooo/api/v1");
  });

  it("converts OpenAI Chat Completions requests to MMSP and bridges MMSP SSE streams", async () => {
    const mmspReq = convertOpenAiToMmspRequest({
      model: "claude-4.5-sonnet",
      reasoning_effort: "high",
      max_completion_tokens: 8192,
      messages: [
        { role: "system", content: "You are helpful." },
        {
          role: "user",
          content: [
            { type: "text", text: "Inspect this" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
          ],
        },
        {
          role: "assistant",
          reasoning_content: "Let me run ls",
          reasoning_opaque: JSON.stringify({ signature: "sig-1" }),
          content: "Running tool",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "bash", arguments: '{"cmd":"ls"}' },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: "README.md",
        },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "bash",
            description: "Run command",
            parameters: { type: "object", properties: { cmd: { type: "string" } } },
          },
        },
      ],
    });

    expect(mmspReq.model).toBe("claude-4.5-sonnet");
    expect(mmspReq.config.system_prompt).toBe("You are helpful.");
    expect(mmspReq.config.max_tokens).toBe(8192);
    expect(mmspReq.config.thinking_level).toBe("high");
    expect(mmspReq.config.tools).toEqual([
      {
        name: "bash",
        description: "Run command",
        parameters: { type: "object", properties: { cmd: { type: "string" } } },
      },
    ]);
    expect(mmspReq.messages).toHaveLength(3);
    expect(mmspReq.messages[0].role).toBe("user");
    expect(mmspReq.messages[0].content_items).toEqual([
      { type: "text.done", text: "Inspect this" },
      { type: "image_url.done", image_url: "data:image/png;base64,AAA" },
    ]);
    expect(mmspReq.messages[1].role).toBe("assistant");
    expect(mmspReq.messages[1].content_items).toEqual([
      { type: "thinking.done", thinking: "Let me run ls", fidelity: { signature: "sig-1" } },
      { type: "text.done", text: "Running tool" },
      { type: "tool_call.done", tool_call_id: "call_1", name: "bash", arguments: { cmd: "ls" } },
    ]);
    expect(mmspReq.messages[2].role).toBe("user");
    expect(mmspReq.messages[2].content_items).toEqual([
      { type: "tool_result.done", tool_call_id: "call_1", text: "README.md" },
    ]);

    // Spin up a mock MMSP upstream server and bridge HTTP server
    const upstreamServer = http.createServer((req, res) => {
      if (req.url === "/api/v1/stream" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            event_type: "delta",
            content_items: [{ type: "thinking.delta", thinking: "Thinking..." }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            event_type: "delta",
            content_items: [{ type: "text.delta", text: "Hello from MMSP!" }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            event_type: "stop",
            finish_reason: "stop",
            content_items: [
              {
                type: "thinking.done",
                thinking: "Thinking...",
                fidelity: { signature: "sig-xyz" },
              },
              { type: "text.done", text: "Hello from MMSP!" },
            ],
            usage_metadata: {
              prompt_tokens: 100,
              cached_tokens: 20,
              thoughts_tokens: 15,
              response_tokens: 10,
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const bridgeServer = http.createServer((req, res) => {
      void handleMmspBridgeRequest(
        req,
        res,
        "penguin-go",
        "chat/completions",
        testDirectory("mmsp-empty-"),
        true,
      );
    });
    await new Promise<void>((resolve) => bridgeServer.listen(0, "127.0.0.1", resolve));
    const bridgePort = (bridgeServer.address() as AddressInfo).port;

    try {
      const response = await fetch(
        `http://127.0.0.1:${bridgePort}/api/mmsp/penguin-go/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer test-key",
            [MMSP_BASE_URL_HEADER]: `http://127.0.0.1:${upstreamPort}/api/v1`,
          },
          body: JSON.stringify({
            model: "claude-4.5-sonnet",
            stream: true,
            messages: [{ role: "user", content: "Hi" }],
          }),
        },
      );
      expect(response.status).toBe(200);
      const sseText = await response.text();
      expect(sseText).toContain('"reasoning_content":"Thinking..."');
      expect(sseText).toContain('"content":"Hello from MMSP!"');
      expect(sseText).toContain('"finish_reason":"stop"');
      expect(sseText).toContain('"prompt_tokens":120');
      expect(sseText).toContain('"completion_tokens":25');
      expect(sseText).toContain("data: [DONE]");
    } finally {
      await new Promise<void>((resolve) => bridgeServer.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    }
  });

  it("resolves !command and $ENV apiKey references when probing provider models", async () => {
    const dir = testDirectory("settings-probe-");
    const baseDir = path.join(dir, "instance");
    const piAgentDir = path.join(dir, "pi-agent");
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(piAgentDir, { recursive: true });
    const secretFile = path.join(dir, "key.txt");
    fs.writeFileSync(secretFile, "sk-command-secret\n");
    fs.writeFileSync(
      path.join(piAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          cmd: { baseUrl: "http://127.0.0.1:1/v1", apiKey: `!/bin/cat ${secretFile}` },
          env: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "${QCE_TEST_PROVIDER_KEY}" },
        },
      }),
    );

    const seen: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    try {
      const fromCommand = await probeProviderModels(
        { providerId: "cmd", baseUrl },
        baseDir,
        piAgentDir,
      );
      expect(fromCommand.models.map((m) => m.id)).toEqual(["model-a", "model-b"]);
      expect(seen[0]).toBe("Bearer sk-command-secret");

      process.env.QCE_TEST_PROVIDER_KEY = "sk-env-secret";
      try {
        const fromEnv = await probeProviderModels(
          { providerId: "env", baseUrl },
          baseDir,
          piAgentDir,
        );
        expect(fromEnv.models).toHaveLength(2);
        expect(seen[1]).toBe("Bearer sk-env-secret");
      } finally {
        delete process.env.QCE_TEST_PROVIDER_KEY;
      }
      await expect(
        probeProviderModels({ providerId: "env", baseUrl }, baseDir, piAgentDir),
      ).rejects.toThrow(SettingsValidationError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
