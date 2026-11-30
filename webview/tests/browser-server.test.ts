// @vitest-environment node

import { fileURLToPath } from "node:url";
import { assert, expect, test } from "vitest";
import { createVitest } from "vitest/node";

const root = fileURLToPath(new URL("..", import.meta.url));

test(
  "parallel browser servers bind distinct ephemeral IPv4 loopback ports",
  { timeout: 15_000 },
  async ({ onTestFinished }) => {
    async function startBrowserServer() {
      const runner = await createVitest("test", {
        root,
        config: "vitest.browser.config.ts",
        watch: false,
      });
      onTestFinished(() => runner.close());
      expect(runner.config.api.port).toBe(0);
      // Explicit test.api binds at startup without running the browser tests.
      const vite = runner.projects[0]?.vite;
      assert(vite?.resolvedUrls?.local[0]);
      const url = new URL(vite.resolvedUrls.local[0]);
      expect(url.hostname).toBe("127.0.0.1");
      const port = Number(url.port);
      expect(port).toBeGreaterThan(0);
      expect(vite.httpServer?.address()).toMatchObject({ address: url.hostname, port });
      return port;
    }

    const [first, second] = await Promise.all([startBrowserServer(), startBrowserServer()]);
    expect(second).not.toBe(first);
  },
);
