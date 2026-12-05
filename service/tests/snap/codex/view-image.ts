import { expect } from "vitest";
import { agentMessages, fixture, send, wait } from "../fixture.ts";
import { seededPng } from "../pixel.ts";

export default fixture({
  description:
    "viewing a local image settles its own call with an empty result and measured duration",
  files: { "image.png": { base64: seededPng(13).toString("base64") } },
  steps: [
    send("Use view_image once on /tmp/sdk-capture/image.png, then reply with just OK."),
    wait("idle"),
  ],
  verify(r) {
    const calls = agentMessages(r)
      .flatMap((m) => m.events ?? [])
      .filter((e) => e.toolName === "ViewImage");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      content: "**ViewImage** `/tmp/sdk-capture/image.png`",
      toolResult: "",
      durationMs: 1,
    });
  },
});
