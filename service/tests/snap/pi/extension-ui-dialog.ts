import { expect } from "vitest";
import { captures } from "../pi-captures.ts";
import { fixture } from "../fixture.ts";

export default fixture({
  ...captures["extension-ui-dialog"],
  verify(r) {
    expect(r.pi!.dialogs).toEqual([
      { kind: "request", id: "confirmation" },
      { kind: "resolved", id: "confirmation" },
    ]);
    expect(r.pi!.checkpoints.dialogOpen).toMatchObject({
      runState: "working",
      terminalCount: 0,
      thinkingClosed: true,
      pendingDialogIds: ["confirmation"],
    });
    expect(r.sessions[0].usage).toMatchObject({ input_tokens: 412, output_tokens: 34, turns: 1 });
  },
});
