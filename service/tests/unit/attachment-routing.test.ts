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
      path: base + "/uploads/file-123.txt",
    };
    for (const content of ["Read this", "/model", ""]) {
      await room.sendMessage(
        content,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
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
