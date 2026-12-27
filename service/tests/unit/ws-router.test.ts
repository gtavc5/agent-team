import { expect, it } from "vitest";
import { parseClientWsMessage } from "../../../shared/ws-protocol";

it("requires an explicit archive purge scope", () => {
  const type = "purge_archived";
  for (const raw of [{}, { projectId: "" }, { projectId: " " }, { projectId: 1 }]) {
    expect(parseClientWsMessage({ type, ...raw })).toEqual({
      ok: false,
      error: "Invalid purge_archived scope",
    });
  }
  for (const projectId of [null, "project-1"]) {
    const message = { type, projectId };
    expect(parseClientWsMessage(message)).toEqual({ ok: true, message });
  }
});
