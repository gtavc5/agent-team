// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  CODEX_SETUP_VALUE,
  isCodexSetup,
  modelLabels,
  needsCodexSetup,
  parseModelId,
  shortModel,
  usableModels,
} from "../src/workspace/models";
import type { CodexAuthState, ModelOption } from "../src/domain/client";

describe("model IDs", () => {
  it("shortens bare and qualified Claude IDs consistently, including dated long-context models", () => {
    expect(shortModel("anthropic/claude-opus-4-6")).toBe(shortModel("claude-opus-4-6"));
    expect(parseModelId("anthropic/claude-opus-4-6-20260501[1m]")).toEqual({
      id: "anthropic/claude-opus-4-6-20260501[1m]",
      provider: "anthropic",
      date: "20260501",
      short: "opus 4.6 [1m]",
    });
  });

  it("only adds provider and date to labels that collide", () => {
    const labels = [
      ["anthropic/claude-opus-4-6-20260401", "opus 4.6 (anthropic, 20260401)"],
      ["anthropic/claude-opus-4-6-20260501", "opus 4.6 (anthropic, 20260501)"],
      ["other/claude-opus-4-6", "opus 4.6 (other)"],
      ["claude-opus-4-6", "opus 4.6"],
      ["provider/gpt-5.6-sol", "gpt 5.6 sol"],
    ];
    expect(modelLabels(labels.map(([id]) => id))).toEqual(
      labels.map(([id, label]) => ({ id, label })),
    );
  });
});

it("gates native Codex by authentication, not by the Pi provider prefix", () => {
  const options = [
    { id: "gpt-5.6", backend: "codex" },
    { id: "openai-codex/gpt-5.6", backend: "pi" },
  ].map((option) => ({ ...option, label: option.id })) as ModelOption[];
  const signedOut: CodexAuthState = {
    cliAvailable: true,
    authenticated: false,
    status: "unauthenticated",
    checkedAt: 0,
  };
  expect(usableModels(options, null)).toBe(options);
  expect(usableModels(options, { ...signedOut, authenticated: true })).toBe(options);
  expect(usableModels(options, signedOut)).toEqual([options[1]]);
  expect(needsCodexSetup(signedOut)).toBe(true);
  expect(needsCodexSetup({ ...signedOut, cliAvailable: false })).toBe(false);
  expect(isCodexSetup(CODEX_SETUP_VALUE)).toBe(true);
  expect(isCodexSetup(options[1].id)).toBe(false);
});

it.each([
  ["claude-fable-5-1[1m]", "fable 5.1 [1m]"],
  ["claude-haiku-4-5-20251001", "haiku 4.5"],
  ["gpt-5.6-sol", "gpt 5.6 sol"],
  ["deepseek-v4-pro", "deepseek v4 pro"],
  ["cursor/composer-2.5", "composer 2.5"],
  ["agy/gemini-4-carbon", "gemini 4 carbon"],
])("shortens %s to %s", (id, label) => {
  expect(shortModel(id)).toBe(label);
});
