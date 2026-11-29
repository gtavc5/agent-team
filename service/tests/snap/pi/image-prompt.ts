import { expect } from "vitest";
import { captures } from "../pi-captures.ts";
import { fixture } from "../fixture.ts";

export default fixture({
  ...captures["image-prompt"],
  verify(r) {
    const { dispatched, retained } = r.pi!.checkpoints;
    expect(dispatched.lastEnvelope).toMatchObject({
      text: "Describe this pixel.",
      attachmentIds: ["pixel.png"],
    });
    expect(retained.lastEnvelope).toEqual(dispatched.lastEnvelope);
  },
});
