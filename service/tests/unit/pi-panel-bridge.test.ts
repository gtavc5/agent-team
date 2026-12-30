import { expect, it } from "vitest";
import { questionOnlyToolset } from "../../src/project/tools";
import { PanelBridge } from "../../src/session/panel-bridge";
import { dispatchPanelTool } from "../../src/session/panel-dispatch";
import { PanelSocket, type ToPi } from "../../src/session/panel-socket";
import { QuestionDialogs } from "../../src/session/questions";
import question from "./fixtures/acp-panel-question.json";

it("opens the recorded ACP question and settles it once on a local answer", async () => {
  const owner = { workspaceId: "chat", agentId: "pi", processGeneration: 1 };
  const dialogs = new QuestionDialogs(
    () => owner,
    () => {},
  );
  const pending = dispatchPanelTool(
    questionOnlyToolset(),
    { kind: "call", name: question.name, params: question.arguments, callId: "question" },
    new AbortController().signal,
    dialogs,
  );
  const [dialog] = dialogs.requests;
  expect(dialog).toMatchObject({ ...owner, method: "questions", ...question.arguments });
  const { requestId } = dialog;
  const answers = [{ id: "q", selected: ["A"] }];
  expect(dialogs.respond(requestId, { requestId, answers })).toBe("accepted");
  expect(dialogs.respond(requestId, { requestId, answers })).toBe("not_found");
  expect(await pending).toEqual({
    isError: false,
    text: JSON.stringify({ status: "answered", answers }),
  });
});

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
