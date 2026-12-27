import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as codex from "../../src/session/codex";
import { startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

afterEach(() => {
  vi.restoreAllMocks();
});

it("does not expose raw Codex auth errors in workspace init", async () => {
  const base = testDirectory("yaat-model-discovery-test-");
  const secret = "test-credential-never-returned-by-model-discovery";
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
    cliAvailable: true,
    authenticated: false,
    status: "error",
    checkedAt: 1,
    error: secret,
  });

  await using client = await startSeededServer(base);
  expect(client.init).toMatchObject({ codexAuth: { status: "error" } });
  expect(JSON.stringify(client.frames)).not.toContain(secret);
});
