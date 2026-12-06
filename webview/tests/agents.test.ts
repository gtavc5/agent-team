// @vitest-environment node
import { it, expect } from "vitest";
import { agentState, isAgentActive, agentQueues } from "../src/workspace/agents";
import { agent } from "./helpers/fixtures";

it("uses explicit waiting state over the legacy busy flag", () => {
  const working = agent("a", { busy: true });
  const waiting = { ...working, state: "waiting" as const };
  expect(agentState(working)).toBe("working");
  expect(agentState(waiting)).toBe("waiting");
  expect(isAgentActive(waiting)).toBe(true);
  expect(agentQueues(working)).toBe(true);
  expect(agentQueues(waiting)).toBe(false);
});
