import { join } from "node:path";
import { it, expect } from "vitest";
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
    for (const content of ["Read this", "/model", ""]) {
      await room.sendMessage(content, undefined, undefined, undefined, undefined, undefined, [
        file,
      ]);
      const row = room.messages.at(-1)!;
      expect(row).toMatchObject({
        content,
        files: [{ name: file.name, url: file.url }],
        status: "queued",
        queuedFor: agent.id,
      });
      const [heading, attachment] = row.queuedEnvelope!.text.split("\n");
      expect(heading).toBe("[Attached files]");
      expect(JSON.parse(attachment)).toEqual({ name: file.name, path: file.path });
    }
  } finally {
    await room.dispose();
    await host.close();
  }
});
