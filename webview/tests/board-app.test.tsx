import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import { agent, message, newMessageFrame } from "./helpers/fixtures";
import {
  bootProjectApp as boot,
  cliceProject,
  cliceSessions,
  resetProjectApp,
  setupProjectApp,
} from "./helpers/projectApp";

const NOW = Date.now();

const { lead: leadSession, worker } = cliceSessions(NOW);
const lead = {
  ...leadSession,
  agents: [agent("a-lead", { name: "Lead", model: "m", avatar: "L", color: "#fff" })],
};

const boardOpener = () =>
  document.querySelector<HTMLButtonElement>('.side-rail [aria-label^="Objectives of"]')!;

const openBoard = () =>
  act(async () => {
    fireEvent.click(boardOpener());
    await import("../src/project/BoardPage");
  });
beforeEach(setupProjectApp);
afterEach(resetProjectApp);

describe("the board over a session", () => {
  it("leaves the session's new messages unread while it covers it", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { sock, recv } = boot([lead, worker], [cliceProject(NOW)], "lead");
    const marks = () => sock.frames("mark_seen");
    await openBoard();
    sock.sent = [];
    recv(
      newMessageFrame("lead", message("n1", { agentId: "a-lead", content: "x", timestamp: NOW })),
    );
    expect(marks()).toEqual([]);
  });
});
