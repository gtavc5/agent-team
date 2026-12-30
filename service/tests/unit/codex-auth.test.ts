import { expect, it, vi } from "vitest";
import { probeCodexAuth } from "../../src/session/codex";

it("reports unavailable when the codex binary is missing without spawning", async () => {
  const transport = vi.fn();
  const result = await probeCodexAuth(
    {},
    {
      codexBinary: () => {
        throw new Error("Codex CLI not found");
      },
      transport,
    },
  );

  expect(result).toMatchObject({
    cliAvailable: false,
    authenticated: false,
    status: "unavailable",
    accountType: null,
    error: "Codex CLI not found",
  });
  expect(transport).not.toHaveBeenCalled();
});
