import { expect, it } from "vitest";
import { PanelBridge } from "../../src/session/panel-bridge";
import { PanelSocket, type ToPi } from "../../src/session/panel-socket";

it("routes the exact panel token and denies malformed or revoked credentials", async () => {
  const bridge = new PanelBridge();
  const { port } = await bridge.listen();
  const register = (instructions: string) =>
    bridge.registerSession({ getToolset: () => ({ instructions, tools: [] }) });
  const authenticate = async (token: string) => {
    const peer = PanelSocket.connect(port, token);
    try {
      return await new Promise<ToPi | undefined>((resolve) => {
        peer.read<ToPi>(resolve);
        peer.signal.addEventListener("abort", () => resolve(undefined), { once: true });
      });
    } finally {
      peer.close();
    }
  };
  try {
    const first = register("First route");
    const second = register("Second route");
    expect(await authenticate(second)).toMatchObject({
      kind: "toolset",
      instructions: "Second route",
    });
    const denied = { kind: "auth_error", code: "unauthorized" };
    expect(await authenticate(`${second}!`)).toEqual(denied);
    bridge.unregisterSession(first);
    expect(await authenticate(first)).toEqual(denied);
  } finally {
    await bridge.close();
  }
});
