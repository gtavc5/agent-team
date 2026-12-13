import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  sanitizePairedCodexCapture,
  SANITIZED_EPOCH_MS,
} from "../../../scripts/dev/codex-paired-sanitize.ts";
import { codexRolloutBinding } from "../../src/storage/host-paths";
import type { HostSessionHandle } from "../../src/session/handle";
import {
  effort,
  fixture,
  panelTools,
  PAIRED_RECORD_CWD,
  resolveToolReply,
  switchModel,
  type Backend,
  type Fixture,
  type Recording,
  type Replay,
} from "../snap/fixture.ts";

interface HarnessReplay extends Replay {
  sessions: HostSessionHandle[];
  workspace: { resolveAgent(): { info: { model: string } } | undefined };
}

interface HarnessModule {
  loadFixture(backend: Backend, name: string): Promise<Fixture>;
  readRecording(file: string): Recording;
  recordingPath(backend: Backend, name: string): string;
  replay(backend: Backend, rec: Recording, f: Fixture): Promise<HarnessReplay>;
  transcript(messages: Replay["messages"], backend?: Backend): string;
}

async function loadHarness(): Promise<HarnessModule> {
  const id = "../snap/harness.ts";
  return (await import(/* @vite-ignore */ id)) as HarnessModule;
}

describe("codex-paired-sanitize", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  it("strips blocked fields, redacts secrets/paths/images, shifts clocks together, and keeps IDs aligned across RPC and rollout", () => {
    const rawCwd = "/Users/alice/private-work/yaat-cap-99";
    const rawThread = "019d1234-1111-7000-8000-aaaaaaaaaaaa";
    const rawSubThread = "019d1234-2222-7000-8000-bbbbbbbbbbbb";
    const rawTurn = "019d1234-3333-7000-8000-cccccccccccc";
    const rawCall = "call_secretRawCall123";
    const rawMsg = "msg_secretRawMsg123";
    const anchorMs = Date.UTC(2026, 11, 13, 10, 0, 0);
    const shiftMs = SANITIZED_EPOCH_MS - anchorMs;

    const rpcEntries: Recording["entries"] = [
      { t: 10, step: { i: 0, op: "send", text: `Read ${rawCwd}/note.txt` } },
      {
        t: 20,
        sent: {
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "agent-team", version: "0" },
            capabilities: { experimentalApi: true, requestAttestation: false },
          },
        },
      },
      {
        t: 30,
        frame: {
          id: 1,
          result: {
            userAgent: "agent-team/0.177.3 (Mac OS; arm64) alice-host",
            codexHome: "/Users/alice/.codex",
            platformFamily: "unix",
            platformOs: "macos",
            account: { email: "alice@secret.internal", accountId: "acct-99" },
          },
        },
      },
      {
        t: 40,
        frame: {
          method: "remoteControl/status/changed",
          params: { serverName: "my-macbook", installationId: "inst-1" },
          emittedAtMs: anchorMs + 40,
        },
      },
      {
        t: 50,
        frame: {
          method: "configWarning",
          params: { summary: "https://private.corp.internal/docs" },
          emittedAtMs: anchorMs + 50,
        },
      },
      {
        t: 60,
        sent: {
          id: 2,
          method: "thread/start",
          params: {
            cwd: rawCwd,
            model: "gpt-6.3-astra",
            sandbox: "danger-full-access",
            approvalPolicy: "never",
            serviceTier: "default",
            config: {
              model_context_window: 872000,
              "features.apps": false,
              "features.sleep_tool": false,
            },
            developerInstructions: "Panel tools of a recorded fixture.",
            dynamicTools: [
              {
                type: "namespace",
                name: "panel",
                description: "The panel tools.",
                tools: [
                  {
                    type: "function",
                    name: "read_note",
                    description: "Read a note.",
                    deferLoading: true,
                    inputSchema: {
                      type: "object",
                      properties: { id: { type: "string" } },
                      required: ["id"],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      {
        t: 70,
        frame: {
          id: 2,
          result: {
            thread: {
              id: rawThread,
              sessionId: rawThread,
              path: `/Users/alice/.codex/sessions/2026/12/13/rollout-2026-12-13T18-00-00-${rawThread}.jsonl`,
              cwd: rawCwd,
              cliVersion: "0.177.3",
              modelProvider: "openai",
              model: "gpt-6.3-astra",
              createdAt: Math.floor(anchorMs / 1000),
              gitInfo: { branch: "secret-branch" },
              environments: [{ cwd: rawCwd }],
            },
            model: "gpt-6.3-astra",
            modelProvider: "openai",
            cwd: rawCwd,
            turnsBackwardsCursor: JSON.stringify({
              requestedThreadId: rawThread,
              rolloutOrdinal: 1,
            }),
          },
        },
      },
      {
        t: 80,
        frame: {
          method: "turn/started",
          params: {
            threadId: rawThread,
            turn: { id: rawTurn, status: "inProgress", startedAt: Math.floor(anchorMs / 1000) },
          },
          emittedAtMs: anchorMs + 80,
        },
      },
      {
        t: 90,
        frame: {
          method: "item/completed",
          params: {
            threadId: rawThread,
            turnId: rawTurn,
            completedAtMs: anchorMs + 90,
            item: {
              type: "reasoning",
              id: "rs_raw123",
              summary: ["Checking /Users/alice/secret.txt with sk-secret1234567890"],
              content: [],
              encrypted_content: "CIPHERTEXT_MUST_DROP",
            },
          },
          emittedAtMs: anchorMs + 90,
        },
      },
      {
        t: 100,
        frame: {
          method: "item/tool/call",
          id: 0,
          params: {
            threadId: rawThread,
            turnId: rawTurn,
            callId: rawCall,
            namespace: "panel",
            tool: "read_note",
            arguments: {
              id: "alpha",
              token: "Bearer superSecretToken123456",
              nested: JSON.stringify({
                threadId: rawThread,
                git_sha: "deadbeef",
                path: `${rawCwd}/a.txt`,
              }),
            },
          },
        },
      },
      {
        t: 110,
        sent: {
          id: 0,
          result: {
            contentItems: [
              {
                type: "inputText",
                text: "Note alpha Bearer abcdefghijklmnopqrstuvwx alice@private.corp 198.51.100.9 8.8.8.8 data:image/png;base64,AAAA",
              },
            ],
            success: true,
          },
        },
      },
      {
        t: 120,
        frame: {
          method: "item/started",
          params: {
            threadId: rawThread,
            turnId: rawTurn,
            item: {
              type: "subAgentActivity",
              id: rawCall,
              kind: "started",
              agentThreadId: rawSubThread,
              agentPath: "/root/worker",
            },
          },
          emittedAtMs: anchorMs + 120,
        },
      },
      {
        t: 130,
        frame: {
          method: "item/completed",
          params: {
            threadId: rawThread,
            turnId: rawTurn,
            item: {
              type: "agentMessage",
              id: rawMsg,
              text: "Done",
              phase: "final_answer",
            },
          },
          emittedAtMs: anchorMs + 130,
        },
      },
      {
        t: 140,
        frame: {
          method: "item/completed",
          params: {
            threadId: rawThread,
            turnId: rawTurn,
            item: {
              type: "imageGeneration",
              id: "img_1",
              status: "completed",
              revisedPrompt: null,
              failure: null,
              generationId: "gen_secret",
              result: "A".repeat(120),
            },
          },
          emittedAtMs: anchorMs + 140,
        },
      },
      {
        t: 150,
        frame: {
          method: "turn/moderationMetadata",
          params: { threadId: rawThread, turnId: rawTurn, metadata: {} },
          emittedAtMs: anchorMs + 150,
        },
      },
    ];

    const rolloutLines = [
      {
        timestamp: new Date(anchorMs + 60).toISOString(),
        ordinal: 0,
        type: "session_meta",
        payload: {
          id: rawThread,
          session_id: rawThread,
          cli_version: "0.177.3",
          model_provider: "openai",
          cwd: rawCwd,
          creator_email: "alice@secret.internal",
          git_branch: "main",
          hostname: "macbook-alice",
          base_instructions: { text: "Base instructions" },
          dynamic_tools: [
            {
              type: "namespace",
              name: "panel",
              tools: [
                {
                  type: "function",
                  name: "read_note",
                  description: "Read a note.",
                  deferLoading: true,
                  encrypted_content: "SECRET_TOOL_BLOB",
                  inputSchema: { type: "object", properties: { id: { type: "string" } } },
                },
              ],
            },
          ],
        },
      },
      {
        timestamp: new Date(anchorMs + 75).toISOString(),
        ordinal: 1,
        type: "turn_context",
        payload: {
          turn_id: rawTurn,
          cwd: rawCwd,
          model: "gpt-6.3-astra",
          effort: "low",
          approval_policy: "never",
          environment: { USER: "alice" },
        },
      },
      {
        timestamp: new Date(anchorMs + 85).toISOString(),
        ordinal: 2,
        type: "world_state",
        payload: { state: "PRIVATE_WORLD_STATE" },
      },
      {
        timestamp: new Date(anchorMs + 86).toISOString(),
        ordinal: 3,
        type: "shell_snapshots",
        payload: { snapshot: "PRIVATE_SHELL" },
      },
      {
        timestamp: new Date(anchorMs + 90).toISOString(),
        ordinal: 4,
        type: "response_item",
        payload: {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "Public reasoning" }],
          encrypted_content: "PRIVATE_CIPHERTEXT",
        },
      },
      {
        timestamp: new Date(anchorMs + 100).toISOString(),
        ordinal: 5,
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: rawCall,
          name: "panel.read_note",
          arguments: JSON.stringify({ id: "alpha", accountId: "acct-99", cwd: rawCwd }),
        },
      },
      {
        timestamp: new Date(anchorMs + 115).toISOString(),
        ordinal: 6,
        type: "token_usage_record",
        payload: {
          thread_id: rawThread,
          turn_id: rawTurn,
          session_id: rawThread,
          response_id: "resp_raw_1",
          model: "gpt-6.3-astra",
          usage: {
            input_tokens: 1000,
            cached_input_tokens: 500,
            cache_write_input_tokens: 0,
            output_tokens: 40,
            reasoning_output_tokens: 10,
            total_tokens: 1040,
          },
        },
      },
      {
        timestamp: new Date(anchorMs + 115).toISOString(),
        ordinal: 7,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 500,
              cache_write_input_tokens: 0,
              output_tokens: 40,
              reasoning_output_tokens: 10,
              total_tokens: 1040,
            },
            model_context_window: 872000,
          },
        },
      },
      {
        timestamp: new Date(anchorMs + 120).toISOString(),
        ordinal: 8,
        type: "event_msg",
        payload: {
          type: "item_started",
          thread_id: rawThread,
          turn_id: rawTurn,
          item: {
            type: "subAgentActivity",
            id: rawCall,
            kind: "started",
            agentThreadId: rawSubThread,
            agentPath: "/root/worker",
          },
        },
      },
      {
        timestamp: new Date(anchorMs + 135).toISOString(),
        ordinal: 9,
        type: "compacted",
        payload: {
          message: "Compacted turn",
          encrypted_content: "DROP_ME",
        },
      },
    ];

    const out = sanitizePairedCodexCapture({
      rpcEntries,
      rolloutLines,
      header: {
        backend: "codex",
        fixture: "test-paired",
        description: "Test paired",
        model: "gpt-6.3-astra[1m]",
        cli: "codex-cli 0.177.3",
        recordedAt: new Date(anchorMs + 200).toISOString(),
      },
      anchorMs,
      cwd: rawCwd,
      hostHints: {
        homedir: "/Users/alice",
        tmpdir: "/var/folders/xx/yy/T",
        username: "alice",
      },
    });

    const serialized = JSON.stringify(out);

    // No raw secrets, paths, blocked fields, or unallowlisted frames/rows.
    for (const forbidden of [
      "/Users/alice",
      rawCwd,
      rawThread,
      rawSubThread,
      rawTurn,
      rawCall,
      rawMsg,
      "alice@secret.internal",
      "alice@private.corp",
      "acct-99",
      "my-macbook",
      "macbook-alice",
      "secret-branch",
      "CIPHERTEXT_MUST_DROP",
      "PRIVATE_CIPHERTEXT",
      "SECRET_TOOL_BLOB",
      "PRIVATE_WORLD_STATE",
      "PRIVATE_SHELL",
      "DROP_ME",
      "sk-secret1234567890",
      "superSecretToken123456",
      "abcdefghijklmnopqrstuvwx",
      "8.8.8.8",
      "data:image/png",
      "A".repeat(101),
      "remoteControl/status/changed",
      "configWarning",
      "turn/moderationMetadata",
      "creator_email",
      "git_branch",
      "encrypted_content",
      "world_state",
      "shell_snapshots",
    ]) {
      expect(serialized, `must not contain ${forbidden}`).not.toContain(forbidden);
    }

    // Preserved test IP (RFC 5737) and safe placeholder values.
    expect(serialized).toContain("198.51.100.9");
    expect(serialized).toContain("192.0.2.1");
    expect(serialized).toContain("user@example.com");
    expect(serialized).toContain("[image]");
    expect(serialized).toContain("<base64 120>");
    expect(serialized).toContain(PAIRED_RECORD_CWD);
    expect(serialized).toContain('"deferLoading":true');

    // Thread IDs & path alignment across RPC + rollout.
    const startFrame = out.rpcEntries.find(
      (e) => "frame" in e && (e.frame as { id?: number }).id === 2,
    ) as {
      frame: { result: { thread: { id: string; path: string }; turnsBackwardsCursor: string } };
    };
    const mappedThread = startFrame.frame.result.thread.id;
    const mappedPath = startFrame.frame.result.thread.path;
    expect(JSON.parse(startFrame.frame.result.turnsBackwardsCursor)).toEqual({
      requestedThreadId: mappedThread,
      rolloutOrdinal: 1,
    });
    expect(
      codexRolloutBinding(mappedThread, mappedPath.replace("/tmp/capture-home/", "")),
    ).toBeTruthy();

    const sessionMeta = out.rolloutLines[0] as {
      timestamp: string;
      payload: { id: string; session_id: string; cwd: string };
    };
    expect(sessionMeta.payload.id).toBe(mappedThread);
    expect(sessionMeta.payload.session_id).toBe(mappedThread);
    expect(sessionMeta.payload.cwd).toBe(PAIRED_RECORD_CWD);

    // Subagent thread ID alignment across RPC and rollout.
    const rpcSub = out.rpcEntries.find(
      (e) =>
        "frame" in e &&
        (e.frame as { params?: { item?: { type?: string } } }).params?.item?.type ===
          "subAgentActivity",
    ) as { frame: { params: { item: { agentThreadId: string } } } };
    const rolloutSub = out.rolloutLines.find(
      (r) => r.type === "event_msg" && (r.payload as { type?: string }).type === "item_started",
    ) as { payload: { thread_id: string; item: { agentThreadId: string } } };
    expect(rolloutSub.payload.thread_id).toBe(mappedThread);
    expect(rolloutSub.payload.item.agentThreadId).toBe(rpcSub.frame.params.item.agentThreadId);

    // Call ID alignment across RPC item/tool/call and rollout function_call, while keeping arg `"id": "alpha"`.
    const rpcToolCall = out.rpcEntries.find(
      (e) => "frame" in e && (e.frame as { method?: string }).method === "item/tool/call",
    ) as { frame: { params: { callId: string; arguments: Record<string, unknown> } } };
    const rolloutFnCall = out.rolloutLines.find(
      (r) =>
        r.type === "response_item" && (r.payload as { type?: string }).type === "function_call",
    ) as { payload: { call_id: string; arguments: string } };
    expect(rolloutFnCall.payload.call_id).toBe(rpcToolCall.frame.params.callId);
    expect(rpcToolCall.frame.params.arguments.id).toBe("alpha");
    expect(JSON.parse(rolloutFnCall.payload.arguments)).toEqual({
      id: "alpha",
      cwd: PAIRED_RECORD_CWD,
    });

    // Shared wall-clock time shift & duplicate checkpoint preservation.
    expect(out.header.recordedAt).toBe(new Date(anchorMs + 200 + shiftMs).toISOString());
    const turnStartedFrame = out.rpcEntries.find(
      (e) => "frame" in e && (e.frame as { method?: string }).method === "turn/started",
    ) as { frame: { emittedAtMs: number } };
    expect(turnStartedFrame.frame.emittedAtMs).toBe(anchorMs + 80 + shiftMs);

    const tokenUsageRow = out.rolloutLines.find((r) => r.type === "token_usage_record") as {
      timestamp: string;
    };
    const tokenCountRow = out.rolloutLines.find(
      (r) => r.type === "event_msg" && (r.payload as { type?: string }).type === "token_count",
    ) as { timestamp: string };
    expect(tokenUsageRow.timestamp).toBe(tokenCountRow.timestamp);
    expect(Date.parse(tokenUsageRow.timestamp)).toBe(anchorMs + 115 + shiftMs);

    // Compacted row preserved without encrypted_content.
    const compactedRow = out.rolloutLines.find((r) => r.type === "compacted") as {
      payload: Record<string, unknown>;
    };
    expect(compactedRow.payload).toEqual({ message: "Compacted turn" });
  });

  it("sanitizes session-lifecycle.jsonl + rollout capture and replays cleanly", async () => {
    const harness = await loadHarness();
    const lifecycleRec = harness.readRecording(harness.recordingPath("codex", "session-lifecycle"));
    const samplePath = join(__dirname, "../snap/codex/session-lifecycle.rollout.jsonl");
    const sampleRollout = readFileSync(samplePath, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    // Inject synthetic host/secret artifacts into rollout metadata to confirm stripping.
    const augmentedRollout: unknown[] = [
      {
        ...sampleRollout[0],
        payload: {
          ...(sampleRollout[0].payload as Record<string, unknown>),
          encrypted_content: "PRIVATE_TOOL",
          creator_email: "ykiko@private.internal",
        },
      },
      {
        timestamp: sampleRollout[0].timestamp,
        ordinal: 999,
        type: "world_state",
        payload: { state: "PRIVATE_STATE", path: "/home/ykiko/work" },
      },
      ...sampleRollout.slice(1),
    ];

    const lastT = lifecycleRec.entries.at(-1)?.t ?? 0;
    const anchorMs = Date.parse(lifecycleRec.header.recordedAt) - lastT;
    const sanitized = sanitizePairedCodexCapture({
      rpcEntries: lifecycleRec.entries,
      rolloutLines: augmentedRollout,
      header: lifecycleRec.header,
      anchorMs,
      cwd: PAIRED_RECORD_CWD,
      hostHints: { homedir: "/home/ykiko" },
    });

    const sanitizedText = JSON.stringify(sanitized);
    expect(sanitizedText).not.toContain("/home/ykiko");
    expect(sanitizedText).not.toContain("PRIVATE_STATE");
    expect(sanitizedText).not.toContain("PRIVATE_TOOL");
    expect(sanitizedText).not.toContain("ykiko@private.internal");
    expect(sanitizedText).not.toContain("encrypted_content");
    expect(sanitized.rolloutLines.some((r) => r.type === "world_state")).toBe(false);
    expect(sanitized.rolloutLines.filter((r) => r.type === "token_usage_record")).toHaveLength(14);
  });

  it("replaces account/host instructions and non-fixture user context with placeholders even without secret patterns", () => {
    const secret = "CONFIDENTIAL_CLIENT_ZEPPELIN_491";
    const fixturePrompt = "Reply with OK.";
    const fixtureDev = "Panel tools of a recorded fixture.";
    const t0 = Date.UTC(2026, 5, 1, 12, 0, 0);
    const sanitized = sanitizePairedCodexCapture({
      rpcEntries: [
        { t: 10, step: { i: 0, op: "send", text: fixturePrompt } },
        {
          t: 20,
          sent: {
            id: 1,
            method: "thread/start",
            params: { developerInstructions: fixtureDev },
          },
        },
      ],
      rolloutLines: [
        {
          timestamp: new Date(t0).toISOString(),
          type: "session_meta",
          payload: {
            id: "11111111-1111-4111-8111-111111111111",
            base_instructions: { text: `Account rule: ${secret}` },
          },
        },
        {
          timestamp: new Date(t0 + 10).toISOString(),
          type: "turn_context",
          payload: {
            turn_id: "turn-1",
            developer_instructions: `Host developer rule: ${secret}`,
            user_instructions: `Personal rule: ${secret}`,
          },
        },
        {
          timestamp: new Date(t0 + 20).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: `Global host prompt: ${secret}` }],
          },
        },
        {
          timestamp: new Date(t0 + 25).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: fixtureDev }],
          },
        },
        {
          timestamp: new Date(t0 + 30).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `# AGENTS.md instructions\n${secret}` }],
          },
        },
        {
          timestamp: new Date(t0 + 40).toISOString(),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: fixturePrompt }],
          },
        },
        {
          timestamp: new Date(t0 + 50).toISOString(),
          type: "compacted",
          payload: {
            message: "",
            replacement_history: [
              {
                type: "message",
                role: "developer",
                content: [{ type: "input_text", text: `Compacted host dev: ${secret}` }],
              },
              {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: `Compacted AGENTS: ${secret}` }],
              },
              {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: fixturePrompt }],
              },
            ],
          },
        },
      ],
      header: {
        backend: "codex",
        fixture: "instruction-privacy",
        description: "privacy test",
        model: "gpt-6-luna",
        recordedAt: new Date(t0 + 100).toISOString(),
      },
      anchorMs: t0,
      cwd: PAIRED_RECORD_CWD,
    });

    const json = JSON.stringify(sanitized);
    expect(json).not.toContain(secret);
    expect(json).toContain("Base instructions placeholder.");
    expect(json).toContain("Developer instructions placeholder.");
    expect(json).toContain("Host context placeholder.");
    expect(json).toContain(fixturePrompt);
    expect(json).toContain(fixtureDev);
  });

  it("replays sanitized session-lifecycle identically", async () => {
    const harness = await loadHarness();
    const lifecycleRec = harness.readRecording(harness.recordingPath("codex", "session-lifecycle"));
    const lifecycleFixture = await harness.loadFixture("codex", "session-lifecycle");
    const samplePath = join(__dirname, "../snap/codex/session-lifecycle.rollout.jsonl");
    const sampleRollout = readFileSync(samplePath, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const lastT = lifecycleRec.entries.at(-1)?.t ?? 0;
    const anchorMs = Date.parse(lifecycleRec.header.recordedAt) - lastT;
    const sanitized = sanitizePairedCodexCapture({
      rpcEntries: lifecycleRec.entries,
      rolloutLines: sampleRollout,
      header: lifecycleRec.header,
      anchorMs,
      cwd: PAIRED_RECORD_CWD,
    });

    const sanitizedRec: Recording = {
      header: sanitized.header,
      entries: sanitized.rpcEntries,
    };
    const replayed = await harness.replay("codex", sanitizedRec, lifecycleFixture);
    lifecycleFixture.verify?.(replayed);

    const originalReplayed = await harness.replay("codex", lifecycleRec, lifecycleFixture);
    expect(harness.transcript(replayed.messages)).toBe(
      harness.transcript(originalReplayed.messages),
    );
  });

  it("supports deferLoading, replyFor, switchModel, and effort steps in snap fixture/harness", async () => {
    const harness = await loadHarness();
    const tools = [
      {
        namespace: "panel",
        name: "read_note",
        description: "Read a note by id.",
        deferLoading: true,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        replyFor: (args: Record<string, unknown>) =>
          args.id === "denied-probe"
            ? { text: "Access denied", success: false }
            : `Note:${String(args.id)}`,
      },
    ];
    const toolset = panelTools(tools);
    expect(toolset.tools[0].tier).toBe("deferred");
    await expect(toolset.tools[0].handler({ id: "alpha" })).resolves.toBe("Note:alpha");
    await expect(toolset.tools[0].handler({ id: "denied-probe" })).rejects.toThrow("Access denied");
    expect(resolveToolReply(tools[0], { id: "beta" })).toEqual({
      text: "Note:beta",
      success: true,
    });

    const f = fixture({
      description: "offline model and effort switch replay",
      model: "gpt-6.3-astra[1m]",
      effort: "low",
      pairedRollout: true,
      tools,
      steps: [switchModel("gpt-6-luna", "low"), { op: "end" }, effort("medium")],
    });
    const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const rec: Recording = {
      header: {
        backend: "codex",
        fixture: "synthetic-model-effort",
        description: f.description,
        model: f.model!,
        recordedAt: new Date(t0 + 30).toISOString(),
      },
      entries: [
        { t: 10, step: { i: 0, ...f.steps[0] } },
        { t: 20, step: { i: 1, ...f.steps[1] } },
        { t: 30, step: { i: 2, ...f.steps[2] } },
      ],
    };
    const r = await harness.replay("codex", rec, f);
    expect(r.sessions).toHaveLength(2);
    expect(r.sessions[1].getState().config).toMatchObject({
      model: "gpt-6-luna",
      effort: "medium",
    });
    expect(r.workspace.resolveAgent()?.info.model).toBe("gpt-6-luna");
  });
});
