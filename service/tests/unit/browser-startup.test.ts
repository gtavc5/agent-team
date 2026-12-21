import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { listenOnLoopback } from "./helpers/http-test-scenarios";
import { startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

it("serves the UI socket when another process owns the browser bridge port", async () => {
  await using occupied = createServer();
  const port = await listenOnLoopback(occupied);
  const base = testDirectory("browser-start-");
  writeFileSync(
    join(base, "config.toml"),
    `[pi]
enabled = false
[browser]
socket = "~/cdp.sock"
port = ${port}
`,
  );
  await using client = await startSeededServer(base);
  expect(client.init.type).toBe("init");
});
