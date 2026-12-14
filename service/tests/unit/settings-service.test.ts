import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/config";
import {
  readSettingsSnapshot,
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
});
