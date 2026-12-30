import {
  agentMentions,
  asideMentions,
  mentionTrigger,
  routeMessage,
} from "../../../shared/mentions";
import { recipientOf, resolveRecipient } from "../../../shared/recipients";
import { wireMessage } from "../../src/workspace/summary";
import { join } from "node:path";
import { it, expect } from "vitest";
import path from "node:path";
import { HostRegistry, LocalHost } from "../../src/session/host";
import { Workspace } from "../../src/workspace/workspace";
import { testDirectory } from "./helpers/temp-directory";

it("keeps an attachment name out of mention routing and local commands", async () => {
  const base = testDirectory("yaat-files-");
  const hosts = new HostRegistry();
  const host = new LocalHost("local", "Local");
  hosts.register(host);
  const room = new Workspace("room", "Chat", "", "local", base, hosts);
  try {
    const agent = room.addAgent("Reader", "gpt-6-astra", "R", "#444", { backend: "codex" });
    room.pauseAgent(agent.id, Date.now() + 60000);
    const file = {
      name: "notes @Unknown draft.txt",
      url: "uploads/file-123.txt",
      path: join(base, "uploads", "file-123.txt"),
    };
    for (const content of ["Read this", "/model", "＠Reader /model", "@unknown /model", ""]) {
      await room.sendMessage(content, undefined, undefined, undefined, undefined, undefined, 0, [
        file,
      ]);
      const row = room.messages.at(-1)!;
      expect(row).toMatchObject({
        content,
        files: [{ name: file.name, url: file.url }],
        status: "queued",
        queuedFor: agent.id,
      });
      expect(row.queuedEnvelope?.text).toContain(
        JSON.stringify({ name: file.name, path: file.path }),
      );
      expect(!!wireMessage(row, { agents: room.agents }).canPromote).toBe(
        !["/model", "＠Reader /model"].includes(content),
      );
      const [heading, attachment] = row.queuedEnvelope!.text.split("\n");
      expect(heading).toBe("[Attached files]");
      expect(JSON.parse(attachment)).toEqual({ name: file.name, path: file.path });
    }
  } finally {
    await room.dispose();
    await host.close();
  }
});

it("keeps files on a shared room message and includes them in each recipient's prompt", async () => {
  const base = testDirectory("yaat-room-files-");
  const hosts = new HostRegistry();
  const host = new LocalHost("local", "Local");
  hosts.register(host);
  const room = new Workspace("room", "Chat", "", "local", base, hosts);
  try {
    const alice = room.addAgent("Alice", "gpt-6-astra", "A", "#444", { backend: "codex" });
    const bob = room.addAgent("Bob", "gpt-6-astra", "B", "#444", { backend: "codex" });
    for (const agent of [alice, bob]) room.pauseAgent(agent.id, Date.now() + 60000);
    const file = {
      name: "notes @Unlisted.txt",
      url: "uploads/file-234.txt",
      path: path.join(base, "uploads", "file-234.txt"),
    };
    await room.sendMessage(
      "@all review this",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      1,
      [file],
    );
    const row = room.messages.at(-1)!;
    expect(row.content).toBe("@all review this");
    expect(row.files).toEqual([{ name: file.name, url: file.url }]);
    expect(row.roomRecipients).toEqual([alice.id, bob.id]);
    expect(row.roomInputs?.map((input) => input.queuedFor)).toEqual([alice.id, bob.id]);
    for (const slot of row.roomInputs ?? []) {
      expect(slot.queuedEnvelope?.text).toContain(
        JSON.stringify({ name: file.name, path: file.path }),
      );
      expect(slot.queuedEnvelope?.text).toContain("review this");
    }
  } finally {
    await room.dispose();
    await host.close();
  }
});

it("routes only the first matching room mention in prose and keeps package names intact", async () => {
  const base = testDirectory("yaat-routing-");
  const hosts = new HostRegistry();
  const host = new LocalHost("local", "Local");
  hosts.register(host);
  const room = new Workspace("room", "Chat", "", "local", base, hosts);
  try {
    const add = (name: string) => {
      const agent = room.addAgent(name, "gpt-6-astra", "R", "#444", { backend: "codex" });
      room.pauseAgent(agent.id, Date.now() + 60000);
      return agent;
    };
    const main = add("Reader");
    add("types");
    const other = add("Perseus");
    const literal = [
      "npm i @types/node",
      "user@Perseus.com .@Perseus @Perseus-test",
      "  > 这里@Perseus",
      "~~~ts",
      "@Perseus",
      "~~~",
      "```",
      "@Perseus",
      "```",
      "Code: `@Perseus` or ``a ` @Perseus``",
    ].join("\n");
    await room.sendMessage(literal);
    expect(room.messages.at(-1)).toMatchObject({
      queuedFor: main.id,
      queuedEnvelope: { text: literal },
    });
    await room.sendMessage(literal + "\n这里＠pErSeUs，帮我 @Reader");
    expect(room.messages.at(-1)).toMatchObject({
      queuedFor: other.id,
      queuedEnvelope: { text: literal + "\n这里＠pErSeUs，帮我 @Reader" },
    });
    const text = "我同意 @Perseus 的看法";
    await room.sendMessage(text, main.id);
    expect(room.messages.at(-1)).toMatchObject({
      to: main.id,
      queuedFor: main.id,
      queuedEnvelope: { text },
    });
    await room.sendMessage("  @Perseus /model");
    expect(room.messages.at(-2)).toMatchObject({ localCommand: true, to: other.id });
  } finally {
    await room.dispose();
    await host.close();
  }
});

it("resolves one main recipient from prose, locks, quoted anchors and delivered rows", () => {
  const agents = [
    { id: "a", name: "Ann" },
    { id: "b", name: "Ann Lee", isDefault: true },
    { id: "c", name: "Reader" },
  ];
  const user = { id: "u", kind: "user" as const, agentId: null, content: "hello" };
  const reply = {
    kind: "agent" as const,
    id: "reply",
    agentId: "a",
    replyTo: user.id,
    content: "schema.sql",
  };
  const messages = [
    user,
    reply,
    { ...user, id: "cmd", localCommand: true, to: "b" },
    { ...user, id: "schedule", triggerId: "task", to: "c" },
    {
      ...user,
      id: "peer",
      from: { role: "lead" as const, name: "Lead", workspaceId: "w" },
      to: "c",
    },
    { ...reply, id: "anchor", agentId: "c", replyTo: undefined },
    { ...reply, id: "gone", agentId: "removed", replyTo: undefined },
  ];
  const room = { agents, messages };
  expect(recipientOf(user, messages)).toBe("a");
  expect(recipientOf({ ...user, queuedFor: "b" }, messages)).toBe("b");
  expect(recipientOf({ ...user, queuedFor: "b", to: "c" }, messages)).toBe("c");
  for (const [text, lock, anchorMessageId, id] of [
    ["Ann Lee: ask @Ann", "c", "anchor", "a"],
    ["Ann Lee，hello", "a", "anchor", "a"],
    ["  Ann Lee：hello", null, "anchor", "b"],
    ["ann lee, hi", null, "anchor", "b"],
    ["Ann Lee 刚才说的不对", null, "anchor", "c"],
    ["Ann Leeway: hello", null, "anchor", "c"],
    ["hello", null, "u", "a"],
    ["hello", null, "gone", "a"],
    ["hello", null, undefined, "a"],
  ] as const)
    expect(resolveRecipient(room, text, lock, { anchorMessageId }).target.id).toBe(id);
  expect(resolveRecipient({ agents, messages: [] }, "", null).target.id).toBe("b");
  expect(resolveRecipient(room, "@Ann @Ann `@Ann Lee`", "b").mentions).toEqual([agents[0]]);
  expect(resolveRecipient(room, "@Ann @Ann Lee", "c").mentions).toEqual(agents.slice(0, 2));
  expect(routeMessage("  @Ann /model", agents).content).toBe("/model");
  expect(
    resolveRecipient({ agents, messages: [reply] }, "check schema.sql", null).suggestion?.id,
  ).toBe("a");
});

it("keeps the last conversational addressee across forwarded commands", () => {
  const agents = [
    { id: "a", name: "Lead" },
    { id: "b", name: "Ayanami" },
  ];
  const turn = {
    kind: "user" as const,
    agentId: null,
    id: "u",
    to: "b",
    content: "/home/foo/bar.ts check this",
  };
  const commands = ["@Lead /compact", " /usage", "/my-tool arg", "/skill:example arg"].map(
    (content, i) => ({
      ...turn,
      id: `cmd${i}`,
      to: "a",
      content,
    }),
  );
  expect(resolveRecipient({ agents, messages: [turn, ...commands] }, "", null).target.id).toBe("b");
});

it("attributes room and Aside references without guessing from mixed or page-only selections", () => {
  const agents = [
    { id: "a", name: "Lead" },
    { id: "b", name: "Ayanami" },
    { id: "c", name: "Reader" },
  ];
  const user = { kind: "user" as const, agentId: null, id: "u", content: "question" };
  const messages = [
    user,
    { kind: "agent" as const, agentId: "b", id: "r", replyTo: "u", content: "answer" },
    { kind: "agent" as const, agentId: "c", id: "s", content: "schema.sql" },
    { ...user, id: "last", to: "a" },
  ];
  const room = { id: "room", agents, messages };
  const asides = [{ id: "side", aside: { parentWorkspaceId: room.id, anchorMessageId: "u" } }];
  const page = { messageId: "__page__" };
  const aside = { sourceWsId: "side", messageId: "advice" };
  const picks = (annotations: { messageId: string; sourceWsId?: string }[], messageId?: string) =>
    resolveRecipient(room, "schema.sql", null, { messageId }, false, { annotations, asides })
      .suggestion?.id;
  expect.soft(resolveRecipient(room, "", null, { anchorMessageId: "u" }).target.id).toBe("b");
  expect.soft(picks([aside])).toBe("b");
  expect.soft(picks([page, { messageId: "u", sourceWsId: room.id }, { messageId: "r" }])).toBe("b");
  expect.soft(picks([aside, { messageId: "s" }])).toBeUndefined();
  expect.soft(picks([page])).toBeUndefined();
  expect.soft(picks([{ messageId: "s" }], "u")).toBe("b");
});

it("shares prose offsets, longest names, unique model aliases and triggers with the composer", () => {
  const roster = [
    { name: "Ann", id: "a-1", model: "antigravity-acp/gemini-4-neon" },
    { name: "Ann Lee", id: "b-1", model: "provider/beta-neon" },
  ];
  const content = "这里@Ann Lee，。＠a-1! @neon @google-ai-ultra/gemini-4-neon";
  expect(agentMentions(content, roster).map(({ start, end }) => content.slice(start, end))).toEqual(
    ["@Ann Lee", "＠a-1"],
  );
  expect(asideMentions(content, roster).map(({ agent }) => agent.id)).toEqual([
    "b-1",
    "a-1",
    "a-1",
  ]);
  expect(mentionTrigger(content, 5)).toEqual({ start: 2, query: "An" });
  expect(mentionTrigger("email@Ann", 8)).toBeUndefined();
  expect(mentionTrigger("> @Ann", 4)).toBeUndefined();
  expect(mentionTrigger("`@Ann`", 4)).toBeUndefined();
});
