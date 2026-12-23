import { agentMentions, asideMentions, mentionTrigger } from "../../../shared/mentions";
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
      await room.sendMessage(
        content,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        0,
        [file],
      );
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
    const multi = room.messages.at(-1)!;
    expect(multi.roomRecipients).toEqual([other.id, main.id]);
    expect(multi.roomInputs?.map((input) => input.queuedFor)).toEqual([other.id, main.id]);
    for (const slot of multi.roomInputs ?? [])
      expect(slot.queuedEnvelope?.text).toBe(literal + "\n这里，帮我");
  } finally {
    await room.dispose();
    await host.close();
  }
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
