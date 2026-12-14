import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsSnapshot, SettingsUpdatePayload } from "../../shared/settings";
import { SettingsPanel } from "../src/panels/SettingsPanel";

const sampleSnapshot: SettingsSnapshot = {
  providers: [
    {
      id: "codex-api",
      name: "Codex API",
      baseUrl: "http://8.160.178.157:8317/v1",
      api: "openai-responses",
      authHeader: true,
      hasApiKey: true,
      apiKeyMasked: "sk-c••••1234",
      models: [
        {
          id: "gpt-5.4-mini",
          name: "gpt-5.4-mini",
          reasoning: true,
          vision: true,
          contextWindow: 272000,
          maxTokens: 32768,
        },
      ],
    },
  ],
  projects: {
    model: "codex-api/gpt-5.4-mini",
    effort: "high",
  },
  pi: {
    offline: true,
  },
  proxy: {
    http_proxy: "",
    https_proxy: "",
    no_proxy: "",
  },
  presets: [
    {
      name: "Codex",
      avatar: "avatars/openai.png",
      color: "#6b9eff",
      model: "codex-api/gpt-5.4-mini",
      effort: "high",
      when_to_use: "Fast implementation",
    },
  ],
  availableAvatars: ["avatars/openai.png", "avatars/claude.jpg"],
};

describe("SettingsPanel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("loads channels, allows adding models and saving configuration", async () => {
    const fetchMock = vi.fn((input: string, init?: RequestInit) => {
      if (input === "api/settings" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(new Response(JSON.stringify(sampleSnapshot), { status: 200 }));
      }
      if (input === "api/settings" && init?.method === "PUT") {
        const rawBody = typeof init.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as SettingsUpdatePayload;
        return Promise.resolve(
          new Response(
            JSON.stringify({ ...body, availableAvatars: sampleSnapshot.availableAvatars }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ error: "Not found" }), { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const onSaved = vi.fn();
    render(<SettingsPanel onSaved={onSaved} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue("Codex API")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("+ Add Model"));
    const modelInputs = screen.getAllByPlaceholderText("gpt-5.4-mini");
    expect(modelInputs.length).toBe(2);
    fireEvent.change(modelInputs[1], { target: { value: "gpt-6-sol" } });

    // Collapse and expand channel
    const collapseBtn = screen.getByTitle("Collapse channel");
    fireEvent.click(collapseBtn);
    expect(screen.queryByPlaceholderText("gpt-5.4-mini")).toBeNull();
    fireEvent.click(screen.getByTitle("Expand channel"));
    expect(screen.getAllByPlaceholderText("gpt-5.4-mini")).toHaveLength(2);

    // Delete first model and re-add so 2 remain
    const deleteButtons = screen.getAllByLabelText("Delete model");
    expect(deleteButtons).toHaveLength(2);

    fireEvent.click(screen.getByText("Save & Apply"));
    await waitFor(() => {
      expect(onSaved).toHaveBeenCalled();
    });

    const putCall = fetchMock.mock.calls.find(
      ([url, init]) => url === "api/settings" && init?.method === "PUT",
    );
    expect(putCall).toBeTruthy();
    const rawPutBody = typeof putCall?.[1]?.body === "string" ? putCall[1].body : "{}";
    const sent = JSON.parse(rawPutBody) as SettingsUpdatePayload;
    expect(sent.providers[0].models).toHaveLength(2);
    expect(sent.providers[0].models[1].id).toBe("gpt-6-sol");
  });
});
