import { stubAgy } from "../agy-stub";
import asideEffort from "../corpus/aside-effort.json";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveAsidePersona, type AsideState } from "../../../shared/aside";
import type { AsideHub } from "../../src/server/aside-hub";
import * as codex from "../../src/session/codex";
import type { HostSessionHandle } from "../../src/session/handle";
import { LocalHost } from "../../src/session/host";
import { readJson } from "../../src/storage/atomic-write";
import { yaatLayout } from "../../src/storage/layout";
import type {
  PromptEnvelope,
  SendHooks,
  SendReceipt,
  SessionConfig,
} from "../../src/session/types";
import {
  closeHistory,
  loadWorkspaceMessages,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import type { Message } from "../../src/workspace/types";
import { FakeSession } from "./fakes";
import { savedAgent, serverDirectories, startSeededServer } from "./helpers/seeded-server";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function asideState(parentId: string): AsideState {
  return {
    parentWorkspaceId: parentId,
    anchorMessageId: "m-anchor",
    anchor: { messageId: "m-anchor", author: "Agent", content: "anchor" },
    advisors: {},
  };
}

function envelopeOf(input: string | PromptEnvelope): PromptEnvelope {
  return typeof input === "string" ? { inputId: "i", text: input } : input;
}

function acceptSend(
  session: { emit: (event: string, payload: unknown) => unknown },
  inputId: string,
  hooks?: SendHooks,
): void {
  hooks?.onBeforeWrite?.({
    inputId,
    generation: 1,
    beforeLeafId: null,
    beforeEntryCount: 0,
    startedAt: Date.now(),
  });
  session.emit("user_message_accepted", { inputId });
}

function finishTurn(
  session: { emit: (event: string, payload: unknown) => unknown },
  text?: string,
): void {
  if (text !== undefined) session.emit("event", { kind: "text_delta", content: text });
  session.emit("event", { kind: "result", content: "" });
}

function seedWorkspace(
  base: string,
  root: string,
  id: string,
  messages: Message[],
  opts: {
    name?: string;
    agents?: ReturnType<typeof savedAgent>[];
    aside?: AsideState;
    createdAt?: number;
  } = {},
): void {
  saveWorkspace(base, {
    id,
    name: opts.name ?? "Main",
    project: "repo",
    hostId: "local",
    cwd: root,
    createdAt: opts.createdAt ?? 1000,
    agents: opts.agents ?? [savedAgent("a-main", "Allen", root)],
    messages,
    ...(opts.aside ? { aside: opts.aside } : {}),
  });
}

function seedMsg(
  id: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return { id, kind: "agent", agentId: "a-main", content, timestamp, status: "done", ...extra };
}

function mockCodexAuth(): void {
  vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
    cliAvailable: true,
    authenticated: true,
    status: "authenticated",
    accountType: "apiKey",
    checkedAt: Date.now(),
  });
}

type AdvisorSpec = NonNullable<Parameters<AsideHub["sendAside"]>[0]["advisors"]>[number];

function advisorSpec(model: string, extra: Partial<AdvisorSpec> = {}): AdvisorSpec {
  return { name: "Claimed", model, avatar: "c", color: "#000", ...extra };
}

type Client = Awaited<ReturnType<typeof startSeededServer>>;

async function rpcAside(
  client: Client,
  parentWorkspaceId: string,
  anchorMessageId: string,
  content: string,
  advisor: AdvisorSpec,
) {
  client.send({
    type: "aside_send",
    requestId: anchorMessageId,
    parentWorkspaceId,
    anchorMessageId,
    content,
    advisors: [advisor],
  });
  expect(await client.next("aside_result")).toMatchObject({ requestId: anchorMessageId, ok: true });
}

function agentByModel<T extends { model?: string }>(agents: T[], model: string): T {
  return agents.find((a) => a.model === model)!;
}

async function nextCreatedAside(client: Client) {
  return (await client.next("aside_created")) as {
    aside: {
      id: string;
      agents: Array<{
        id: string;
        model: string;
      }>;
    };
  };
}

interface SentRecord {
  agentId: string;
  text: string;
  config: SessionConfig;
}

function installFakeSessions(sent: SentRecord[]) {
  const sessionsByAgentId = new Map<string, FakeSession>();
  const register = (id: string, config: SessionConfig): HostSessionHandle => {
    const session = Object.assign(new FakeSession(config), {
      setRoutedModel: (model: string, effort?: string) => {
        session.setModel(model, effort, false);
        return Promise.resolve();
      },
    });
    session.abort = () => {
      session.isRunning = false;
    };
    session.on("event", (e: { kind: string }) => {
      if (e.kind === "result") session.isRunning = false;
    });
    (session as unknown as HostSessionHandle).send = (
      input: string | PromptEnvelope,
      hooks?: SendHooks,
    ): Promise<SendReceipt> => {
      const envelope = envelopeOf(input);
      sent.push({
        agentId: id,
        text: envelope.text,
        config: { ...session.getState().config },
      });
      session.sent.push(envelope.text);
      session.isRunning = true;
      acceptSend(session, envelope.inputId, hooks);
      return Promise.resolve({ disposition: "started" });
    };
    sessionsByAgentId.set(id, session);
    return session;
  };
  vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
  vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
    register(id, state.config),
  );
  return sessionsByAgentId;
}

async function waitDone(client: Client, asideId: string, n: number): Promise<void> {
  await vi.waitFor(() => {
    const done = client
      .all("message_done")
      .filter((f) => (f as { workspaceId?: string }).workspaceId === asideId);
    expect(done.length).toBeGreaterThanOrEqual(n);
  });
}

function serverDirs(prefix: string) {
  mockCodexAuth();
  return serverDirectories(prefix, (dir) => {
    onTestFinished(() => {
      closeHistory(dir);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
  });
}

it("dispatches a read-only Ultra Aside on ACP by default", async () => {
  const { base, root, web } = serverDirs("yaat-aside-gemini-");
  const parent = "ws-main";
  const anchor = "first-reply";
  const modelId = "gemini-4-neon";
  const ultra = `google-ai-ultra/${modelId}`;
  const acp = `antigravity-acp/${modelId}`;
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\n[pi.acp.proxy]\nenabled = false\n");
  for (const [key, value] of Object.entries(stubAgy(base))) vi.stubEnv(key, value);
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
    { id: ultra, provider: "google-ai-ultra", modelId },
    { id: acp, provider: "antigravity-acp", modelId },
  ]);
  seedWorkspace(base, root, parent, [seedMsg(anchor, "Anchor reply", 1001)]);
  saveIndex(base, [parent]);
  const sent: SentRecord[] = [];
  installFakeSessions(sent);
  await using client = await startSeededServer(base, web);

  await rpcAside(client, parent, anchor, "Review this", advisorSpec(ultra));
  const { agents } = (await nextCreatedAside(client)).aside;
  expect(agents).toMatchObject([{ model: ultra }]);
  expect(sent).toMatchObject([{ config: { model: acp, readOnly: true } }]);
});

it("carries an Aside reply forward across Gemini pools", async () => {
  const { base, root, web } = serverDirs("yaat-aside-model-carry-");
  const wsId = "ws-main";
  seedWorkspace(base, root, wsId, [
    seedMsg("m-1", "First anchor", 1001),
    seedMsg("m-2", "Second anchor", 1002),
  ]);
  saveIndex(base, [wsId]);

  const sent: SentRecord[] = [];
  const sessionsByAgentId = installFakeSessions(sent);

  await using client = await startSeededServer(base, web);

  await rpcAside(
    client,
    wsId,
    "m-1",
    "Check auth",
    advisorSpec("antigravity-acp/gemini-4-carbon", {
      name: "Ayanami",
      avatar: "avatars/Ayanami.jpg",
      color: "#A5B4FC",
    }),
  );
  const created1 = await nextCreatedAside(client);
  const ayanami = agentByModel(created1.aside.agents, "antigravity-acp/gemini-4-carbon");
  finishTurn(sessionsByAgentId.get(ayanami.id)!, "Carbon says use CSRF double-submit.");
  await waitDone(client, created1.aside.id, 2);

  await rpcAside(
    client,
    wsId,
    "m-2",
    "Follow up on anchor 2",
    advisorSpec("google-ai-ultra/gemini-4-carbon", {
      name: "Shorekeeper",
      avatar: "avatars/Shorekeeper.jpg",
      color: "#7DD3FC",
    }),
  );
  const created2 = await nextCreatedAside(client);
  const shorekeeper2 = agentByModel(created2.aside.agents, "google-ai-ultra/gemini-4-carbon");

  const shorekeeperPrompt = sent.find((s) => s.agentId === shorekeeper2.id)!.text;

  expect(shorekeeperPrompt).toContain("Carbon says use CSRF double-submit.");
});

it.each([false, true])(
  "hides an Aside and preserves its queued input when the parent is unavailable (indexed: %s)",
  async (indexed) => {
    const { base, root, web } = serverDirectories("yaat-aside-orphan-", (dir) => {
      onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    });
    const id = "ws-aside-orphan";
    const parent = "ws-missing-parent";
    const active = "ws-active";
    const pending = seedMsg("queued", "before restart", 1001, {
      kind: "user",
      agentId: null,
      status: "queued",
      queuedFor: "advisor",
    });
    seedWorkspace(base, root, id, [pending], {
      agents: [savedAgent("advisor", "Perseus", root)],
      aside: asideState(parent),
    });
    seedWorkspace(base, root, active, [], { createdAt: Date.now() });
    const layout = yaatLayout(base);
    const metadataFile = layout.workspaceMetadataFile(id);
    const metadata = fs.readFileSync(metadataFile, "utf8");
    if (indexed) fs.writeFileSync(layout.workspaceMetadataFile(parent), "{");
    const unavailable = indexed ? [id, parent] : [id];
    saveIndex(base, [...unavailable, active]);
    closeHistory(base);

    {
      await using running = await startSeededServer(base, web);
      expect(running.init.asides ?? []).toEqual([]);
      running.send({ type: "delete_workspace", workspaceId: active });
      expect((await running.next("workspace_deleted")).workspaceId).toBe(active);
    }
    const index = readJson<{ workspaceIds: string[] }>(layout.workspaceIndexFile);
    expect(index?.workspaceIds.sort()).toEqual(unavailable.sort());
    expect(fs.readFileSync(metadataFile, "utf8")).toBe(metadata);
    try {
      expect(loadWorkspaceMessages(base, id)).toEqual([pending]);
    } finally {
      closeHistory(base);
    }
  },
);

describe("Aside parent effort", () => {
  it("uses the model preset only when the matching parent has no explicit level", () => {
    const { parent, joined } = asideEffort.live;
    const identity = { name: "Allen", avatar: "a", color: "#111" };
    const resolve = (effort: string | null | undefined, preset?: string) =>
      resolveAsidePersona({
        modelId: joined.model,
        parentAgents: [{ ...identity, model: parent.model, effort }],
        presets: preset ? [{ ...identity, model: joined.model, effort: preset }] : [],
        usedNames: new Set(),
      });
    expect(resolve(` ${parent.effort} `, "low")).toMatchObject({
      persona: { defaultEffort: parent.effort },
    });
    expect(resolve(parent.effort)).toMatchObject({ persona: { defaultEffort: parent.effort } });
    for (const unset of [null, undefined, "", "  "])
      expect(resolve(unset, "low")).toMatchObject({ persona: { defaultEffort: "low" } });
  });
});
