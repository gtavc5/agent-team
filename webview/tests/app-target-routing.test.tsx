import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { fireEvent, cleanup, screen } from "@testing-library/react";
import { resolveTargetState } from "../src/composer/targetRouting";
import type { Message, Project, Workspace } from "../src/domain/client";
import { type FakeSocket, initFrame } from "./fakeSocket";
import { bootProjectApp, setupProjectApp, resetProjectApp, frame } from "./helpers/projectApp";
import { flushEffects } from "./helpers/appTestKit";
import { receive } from "./helpers/stateTestKit";
import { agent, workspace, message, project } from "./helpers/fixtures";
const ALICE = agent("a1", { name: "Alice" }),
  BOB = agent("a2", { name: "Bob", isDefault: false });
const room = (over: Partial<Workspace> = {}) =>
  workspace("w1", { name: "Room", agents: [ALICE, BOB], ...over });
const agentMsg = (id: string, agentId: string, over: Partial<Message> = {}) =>
  message(id, { agentId, content: `reply ${id}`, timestamp: 1000, ...over });
function boot(
  rooms: (Pick<Workspace, "id" | "name" | "agents"> & Partial<Workspace>)[],
  projects: Project[] = [],
  language = "en",
) {
  const { sock, history } = bootProjectApp(
    rooms.map((r) => workspace(r.id, { ...r, messages: [] })),
    projects,
    rooms[0].id,
    {
      config: { ...initFrame([]).config, user: { name: "User", avatar: "U", language } },
    },
  );
  for (const r of rooms) if (r.messages) history(r.id, r.messages);
  frame();
  return sock;
}
const composer = () => document.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
const targetBtn = () => document.querySelector<HTMLButtonElement>(".target-select-btn");
const targetName = () => targetBtn()?.querySelector(".target-select-name")?.textContent;
const mentionButtons = () => document.querySelectorAll(".btn-mention-agent");
const sendFrames = (sock: FakeSocket) => sock.frames("send_message");
const selectWorkspace = (name: string) => fireEvent.click(screen.getByTitle(name));
const typeDraft = (text: string) =>
  fireEvent.change(composer(), { target: { value: text, selectionStart: text.length } });
async function pressEnter(sock: FakeSocket) {
  const count = sendFrames(sock).length;
  await flushEffects(() => fireEvent.keyDown(composer(), { key: "Enter" }));
  const sent = sendFrames(sock)[count];
  if (sent) {
    await flushEffects(() => sock.receive({ type: "send_receipt", requestId: sent.requestId }));
  }
}
async function sendText(sock: FakeSocket, text: string) {
  typeDraft(text);
  await pressEnter(sock);
}
beforeEach(setupProjectApp);
afterEach(() => {
  cleanup();
  resetProjectApp();
});
describe("Same-room peer discussion controls", () => {
  it("deduplicates valid multi-target mentions in order and expands both all aliases", () => {
    const agents = [ALICE, BOB];
    for (const text of ["@Bob @Alice @Bob hello", "@Bob @all hello", "@Bob @全体 hello"]) {
      const state = resolveTargetState(agents, ALICE.id, text);
      expect(state.targetAgents).toEqual([BOB, ALICE]);
      expect(state.sendTarget).toBeUndefined();
    }
    expect(resolveTargetState(agents, BOB.id, "@Alice hi").targetAgents).toEqual([ALICE]);
    expect(
      resolveTargetState(agents, BOB.id, "@Alice ` @all `\n```\n@全体\n```").targetAgents,
    ).toEqual([ALICE]);
    expect(resolveTargetState(agents, BOB.id, "@all /usage").targetAgents).toEqual([ALICE]);
  });

  it("shows discussion controls only for a multi-target draft and sends the selected round count", async () => {
    const sock = boot([room()]);
    expect(screen.queryByText(/No cross-review|不互评/)).toBeNull();
    const text = "@all proposal";
    typeDraft(text);
    expect(screen.getByText(/Send to Alice, Bob|发送给 Alice、Bob/)).toBeTruthy();
    const toggle = screen.getByRole("button", { name: /No cross-review|不互评/ });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: /1 round|互评 1 轮/ }));
    expect(screen.getByRole("button", { name: /2 rounds|互评 2 轮/ })).toBeTruthy();
    await pressEnter(sock);
    expect(sendFrames(sock).at(-1)).toMatchObject({ content: text, discussionRounds: 2 });
    expect(screen.queryByText(/2 rounds|互评 2 轮/)).toBeNull();
    typeDraft(text);
    expect(screen.getByRole("button", { name: /No cross-review|不互评/ })).toBeTruthy();
  });

  it("restores review rounds with an unsent room draft", async () => {
    const sock = boot([
      { id: "w1", name: "First", agents: [ALICE, BOB] },
      { id: "w2", name: "Second", agents: [BOB] },
    ]);
    fireEvent.change(composer(), { target: { value: "@all proposal" } });
    fireEvent.click(screen.getByRole("button", { name: "No cross-review" }));
    selectWorkspace("Second");
    selectWorkspace("First");
    expect(composer().value).toBe("@all proposal");
    await pressEnter(sock);
    expect(sendFrames(sock).at(-1)).toMatchObject({
      content: "@all proposal",
      discussionRounds: 1,
    });
  });
  it.each(["@all proposal", "@Alice @a1 proposal"])(
    "clears conflicting recipients on explicit pick: %s",
    async (text) => {
      const sock = boot([room()]);
      typeDraft(text);
      fireEvent.click(targetBtn()!);
      fireEvent.click(screen.getByText("Bob", { exact: true }));
      expect(composer().value).toBe("proposal");
      await pressEnter(sock);
      expect(sendFrames(sock).at(-1)).toMatchObject({ content: "proposal", target: BOB.id });
    },
  );

  it.each([
    [
      "en",
      "Send to Alice, Bob",
      "No cross-review",
      "Cross-review 1/2",
      "Final synthesis",
      "Relay from Alice (2/2)",
      "2-hop limit reached",
    ],
    [
      "zh-CN",
      "发送给 Alice、Bob",
      "不互评",
      "交叉确认 1/2",
      "最终结论",
      "由 Alice 转交 (2/2)",
      "已达 2 跳上限",
    ],
  ])(
    "renders the %s composer and reply labels, including the live relay limit",
    (language, hint, toggle, review, synthesis, relay, limit) => {
      const sock = boot(
        [
          room({
            messages: [
              agentMsg("review", ALICE.id, { discussion: { kind: "review", round: 1, rounds: 2 } }),
              agentMsg("synthesis", ALICE.id, { discussion: { kind: "synthesis" } }),
              agentMsg("relay", BOB.id, {
                status: "streaming",
                discussion: { kind: "relay", from: "Alice", hop: 2 },
              }),
            ],
          }),
        ],
        [],
        language,
      );
      typeDraft("@all ");
      expect(screen.getByText(hint)).toBeTruthy();
      expect(screen.getByRole("button", { name: toggle })).toBeTruthy();
      expect(screen.getByText(review)).toBeTruthy();
      expect(screen.getByText(synthesis)).toBeTruthy();
      expect(screen.getByText(relay)).toBeTruthy();
      receive(sock, {
        type: "message_done",
        workspaceId: "w1",
        messageId: "relay",
        status: "done",
        content: "Done",
        discussion: { kind: "relay", from: "Alice", hop: 2, limitReached: true },
      });
      expect(screen.getByText(limit)).toBeTruthy();
    },
  );
});

describe("App target agent routing and quick @ mention", () => {
  it("shows TargetAgentSelect and bottom-right @AgentName only on finished turn-tail messages", () => {
    boot([
      room({
        messages: [
          message("u1", { kind: "user", agentId: null, content: "hi", timestamp: 900 }),
          agentMsg("m1", ALICE.id, { timestamp: 1000, turnId: "t1" }),
          agentMsg("m2", ALICE.id, { timestamp: 1001, turnId: "t1" }),
          agentMsg("m3", BOB.id, { timestamp: 1002, turnId: "t2" }),
          agentMsg("m4", BOB.id, { timestamp: 1003, turnId: "t3", status: "streaming" }),
        ],
      }),
    ]);

    const btn = targetBtn()!;
    expect(btn).toBeTruthy();
    expect(btn.querySelector(".target-select-name")!.textContent).toBe("Alice");
    expect(btn.className).not.toContain("is-locked");

    // u1 (user): no button
    expect(document.querySelector("#msg-u1 .btn-mention-agent")).toBeNull();
    // m1 (intermediate in turn t1): no button
    expect(document.querySelector("#msg-m1 .btn-mention-agent")).toBeNull();
    // m2 (tail of turn t1): shows @Alice
    expect(document.querySelector("#msg-m2 .btn-mention-agent")!.textContent).toBe("@Alice");
    // m3 (tail of turn t2): shows @Bob
    expect(document.querySelector("#msg-m3 .btn-mention-agent")!.textContent).toBe("@Bob");
    // m4 (streaming): no button
    expect(document.querySelector("#msg-m4 .btn-mention-agent")).toBeNull();
    expect(mentionButtons()).toHaveLength(2);
  });

  it("locks target to Bob when clicking @Bob and sends consecutive messages with target=bob.id", async () => {
    const sock = boot([room({ messages: [agentMsg("m1", BOB.id)] })]);

    const bobBtn = document.querySelector<HTMLButtonElement>("#msg-m1 .btn-mention-agent")!;
    fireEvent.click(bobBtn);

    expect(document.activeElement).toBe(composer());
    expect(targetName()).toBe("Bob");
    expect(targetBtn()!.className).toContain("is-locked");

    await sendText(sock, "first question");
    await sendText(sock, "follow-up question");

    const sends = sendFrames(sock);
    expect(sends).toHaveLength(2);
    expect(sends[0]).toMatchObject({
      workspaceId: "w1",
      content: "first question",
      target: BOB.id,
    });
    expect(sends[1]).toMatchObject({
      workspaceId: "w1",
      content: "follow-up question",
      target: BOB.id,
    });
    // Lock persists across sends
    expect(targetName()).toBe("Bob");
    expect(targetBtn()!.className).toContain("is-locked");
  });

  it("supports temporary @Alice override while locked to Bob, then resumes routing to Bob", async () => {
    const sock = boot([room({ messages: [agentMsg("m1", BOB.id)] })]);

    fireEvent.click(document.querySelector("#msg-m1 .btn-mention-agent")!);
    expect(targetBtn()!.className).toContain("is-locked");

    const input = composer();
    typeDraft("@Alice hello");
    expect(targetName()).toBe("Alice");
    expect(targetBtn()!.className).toContain("is-override");
    expect(targetBtn()!.className).not.toContain("is-locked");

    await pressEnter(sock);

    // mentionTarget resets cleanly after send, restoring locked Bob indicator
    expect(input.value).toBe("");
    expect(targetName()).toBe("Bob");
    expect(targetBtn()!.className).toContain("is-locked");
    expect(targetBtn()!.className).not.toContain("is-override");

    await sendText(sock, "back to bob");

    const sends = sendFrames(sock);
    expect(sends).toHaveLength(2);
    expect(sends[0].content).toBe("@Alice hello");
    expect(sends[0].target).toBeUndefined();
    expect(sends[1]).toMatchObject({
      workspaceId: "w1",
      content: "back to bob",
      target: BOB.id,
    });
  });

  it("resets lock to default when clicking @Alice or selecting Alice in popover and strips conflicting leading @Bob", async () => {
    const sock = boot([
      room({
        messages: [
          agentMsg("m1", ALICE.id, { timestamp: 1000 }),
          agentMsg("m2", BOB.id, { timestamp: 1001 }),
        ],
      }),
    ]);

    // Lock to Bob via @Bob
    fireEvent.click(document.querySelector("#msg-m2 .btn-mention-agent")!);
    expect(targetBtn()!.className).toContain("is-locked");

    // Draft starts with conflicting @Bob mention
    typeDraft("@Bob hi");

    // Click @Alice on Alice's message -> unlocks to default and strips "@Bob "
    fireEvent.click(document.querySelector("#msg-m1 .btn-mention-agent")!);
    expect(composer().value).toBe("hi");
    expect(document.activeElement).toBe(composer());
    expect(targetName()).toBe("Alice");
    expect(targetBtn()!.className).not.toContain("is-locked");

    await pressEnter(sock);
    expect(sendFrames(sock)[0].target).toBeUndefined();
    expect(sendFrames(sock)[0].content).toBe("hi");

    // Lock to Bob via TargetAgentSelect popover, then switch back to Alice via popover
    fireEvent.click(targetBtn()!);
    const options = [...document.querySelectorAll<HTMLButtonElement>(".target-select-option")];
    fireEvent.click(options[1]); // Bob
    expect(targetBtn()!.className).toContain("is-locked");

    typeDraft("@a2 check this");
    fireEvent.click(targetBtn()!);
    const options2 = [...document.querySelectorAll<HTMLButtonElement>(".target-select-option")];
    fireEvent.click(options2[0]); // Alice (default)
    expect(composer().value).toBe("check this");
    expect(targetBtn()!.className).not.toContain("is-locked");

    await pressEnter(sock);
    expect(sendFrames(sock)[1].content).toBe("check this");
    expect(sendFrames(sock)[1].target).toBeUndefined();
  });

  it("remembers locked target independently per workspace", async () => {
    const sock = boot([
      {
        id: "w1",
        name: "ws1",
        agents: [ALICE, BOB],
        messages: [agentMsg("m1", BOB.id, { timestamp: 1000 })],
      },
      {
        id: "w2",
        name: "ws2",
        agents: [ALICE, BOB],
        messages: [agentMsg("m2", ALICE.id, { timestamp: 1000 })],
      },
    ]);

    // Lock ws1 to Bob
    fireEvent.click(document.querySelector("#msg-m1 .btn-mention-agent")!);
    expect(targetName()).toBe("Bob");

    // Switch to ws2: should default to Alice
    selectWorkspace("ws2");
    expect(targetName()).toBe("Alice");
    expect(targetBtn()!.className).not.toContain("is-locked");
    await sendText(sock, "msg in ws2");

    // Switch back to ws1: still locked to Bob
    selectWorkspace("ws1");
    expect(targetName()).toBe("Bob");
    expect(targetBtn()!.className).toContain("is-locked");
    await sendText(sock, "msg in ws1");

    const sends = sendFrames(sock);
    expect(sends).toHaveLength(2);
    expect(sends[0].workspaceId).toBe("w2");
    expect(sends[0].target).toBeUndefined();
    expect(sends[1]).toMatchObject({ workspaceId: "w1", content: "msg in ws1", target: BOB.id });
  });

  it("hides TargetAgentSelect and bottom-right @ buttons in a single-agent workspace", async () => {
    const sock = boot([
      {
        id: "w1",
        name: "Single",
        agents: [ALICE],
        messages: [agentMsg("m1", ALICE.id, { timestamp: 1000 })],
      },
    ]);

    expect(targetBtn()).toBeNull();
    expect(mentionButtons()).toHaveLength(0);

    await sendText(sock, "solo message");
    const sends = sendFrames(sock);
    expect(sends).toHaveLength(1);
    expect(sends[0].content).toBe("solo message");
    expect(sends[0].target).toBeUndefined();
  });

  it("disables TargetAgentSelect and hides bottom-right @ action in a sealed project", () => {
    const sealedProject = project("p1", { status: "sealed", leadWorkspaceId: "w1" });

    boot(
      [
        {
          id: "w1",
          name: "Sealed WS",
          agents: [ALICE, BOB],
          projectLink: { projectId: "p1", role: "lead" },
          messages: [agentMsg("m1", BOB.id, { timestamp: 1000 })],
        },
      ],
      [sealedProject],
    );

    const btn = targetBtn()!;
    expect(btn).toBeTruthy();
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(document.querySelector(".target-select-popover")).toBeNull();
    expect(mentionButtons()).toHaveLength(0);
  });
});
