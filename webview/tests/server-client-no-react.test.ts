// @vitest-environment node
import { expect, it, vi } from "vitest";

vi.mock("react", () => {
  throw new Error("The standalone transport must not load React");
});

it("loads ServerClient for a headless replay without a React runtime", async () => {
  const { ServerClient } = await import("../src/state/serverClient");
  expect(typeof ServerClient).toBe("function");
});
