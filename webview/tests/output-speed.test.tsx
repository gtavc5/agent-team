import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageStatus } from "../src/chat/AgentMessageHeader";
import type { OutputSpeed } from "../src/domain/client";
import { AgentsPanel } from "../src/panels/AgentsPanel";
import { ClientStore, type FlushScheduler } from "../src/state/clientStore";
import { resetLocaleForTests, setLocaleOverride } from "../src/ui/i18n";
import { agentsActions } from "./helpers/agentsPanel";
import { agent, message, workspace } from "./helpers/fixtures";
import { bootProjectApp, stubAppSocket } from "./helpers/projectApp";
import { receive } from "./helpers/stateTestKit";

const MANUAL_SCHEDULER: FlushScheduler = {
  isHidden: () => false,
  scheduleFrame: () => () => {},
  scheduleHidden: () => () => {},
};

const DECODE_SPEED: OutputSpeed = {
  tps: 42.6,
  outputTokens: 1200,
  decodeMs: 28_169,
  basis: "decode",
  ttftMs: 450,
};

const MODEL_SPEED: OutputSpeed = {
  tps: 8.36,
  outputTokens: 50,
  decodeMs: 5_980,
  basis: "model",
};

afterEach(() => {
  cleanup();
  resetLocaleForTests();
  vi.restoreAllMocks();
});

describe("MessageStatus output speed", () => {
  it("renders tok/s alongside context chip with localized en and zh-CN tooltips, and omits when unset", () => {
    const { container, rerender } = render(<MessageStatus msg={{}} />);
    expect(container.firstElementChild).toBeNull();

    rerender(
      <MessageStatus
        msg={{
          context: { tokens: 12_000, window: 200_000, estimated: true },
          outputSpeed: DECODE_SPEED,
        }}
      />,
    );
    const chip = container.querySelector(".speed-chip")!;
    expect(chip.textContent).toBe("43 tok/s");
    expect(chip.getAttribute("title")).toBe(
      "Output speed: 43 tok/s (1,200 output tokens, 28.2s, TTFT 450ms, output / decode)",
    );

    act(() => setLocaleOverride("zh-CN"));
    expect(container.querySelector(".speed-chip")!.getAttribute("title")).toBe(
      "输出速度：43 tok/s（输出 1,200 tokens，耗时 28.2秒，首字 450毫秒，输出 / 解码耗时）",
    );

    rerender(<MessageStatus msg={{ outputSpeed: MODEL_SPEED }} />);
    const modelChip = container.querySelector(".speed-chip")!;
    expect(modelChip.textContent).toBe("8.4 tok/s");
    expect(modelChip.getAttribute("title")).toBe(
      "输出速度：8.4 tok/s（输出 50 tokens，耗时 6秒，输出 / 模型耗时）",
    );

    act(() => setLocaleOverride("en"));
    expect(container.querySelector(".speed-chip")!.getAttribute("title")).toBe(
      "Output speed: 8.4 tok/s (50 output tokens, 6s, output / model)",
    );
  });
});

describe("AgentsPanel output speed", () => {
  const panelEl = (agents: ReturnType<typeof agent>[]) => (
    <AgentsPanel
      sessions={[workspace("w1", { name: "Main", agents })]}
      project={undefined}
      activeWsId="w1"
      connected
      models={[]}
      actions={agentsActions()}
    />
  );

  it("renders tok/s beside context usage, with unknown context, or standalone, and localizes tooltip", () => {
    const { container, rerender } = render(
      panelEl([
        agent("a1", {
          name: "Alpha",
          context: { tokens: 96_000, window: 1_000_000, estimated: true },
          outputSpeed: DECODE_SPEED,
        }),
        agent("a2", { name: "Beta", context: null, outputSpeed: MODEL_SPEED }),
        agent("a3", { name: "Gamma", outputSpeed: MODEL_SPEED }),
        agent("a4", { name: "Delta" }),
      ]),
    );

    const rows = [...container.querySelectorAll(".ap-agent")];
    expect(rows[0].querySelector(".ap-context")?.textContent).toBe("10% / 1M");
    expect(rows[0].querySelector(".ap-speed")?.textContent).toBe("43 tok/s");
    expect(rows[0].querySelector(".ap-speed")?.getAttribute("title")).toBe(
      "Output speed: 43 tok/s (1,200 output tokens, 28.2s, TTFT 450ms, output / decode)",
    );

    expect(rows[1].querySelector(".ap-context")?.textContent).toContain("ctx unknown");
    expect(rows[1].querySelector(".ap-speed")?.textContent).toBe("8.4 tok/s");

    expect(rows[2].querySelector(".ap-speed")?.textContent).toBe("8.4 tok/s");
    expect(rows[3].querySelector(".ap-context")).toBeNull();

    act(() => setLocaleOverride("zh-CN"));
    expect(rows[0].querySelector(".ap-speed")?.getAttribute("title")).toBe(
      "输出速度：43 tok/s（输出 1,200 tokens，耗时 28.2秒，首字 450毫秒，输出 / 解码耗时）",
    );

    // Clearing outputSpeed removes the speed label cleanly.
    rerender(panelEl([agent("a1", { name: "Alpha" })]));
    expect(container.querySelector(".ap-speed")).toBeNull();
  });

  it("re-renders AgentsPanelHost live when only agent.outputSpeed changes mid-turn", async () => {
    stubAppSocket();
    try {
      const a1 = agent("a1", {
        name: "Alpha",
        busy: true,
        state: "working",
        context: { tokens: 96_000, window: 1_000_000, estimated: true },
      });
      const { sock, unmount } = bootProjectApp(
        [workspace("w1", { name: "Main", agents: [a1] })],
        [],
        "w1",
      );
      try {
        fireEvent.click(document.querySelector(".agents-chip")!);
        await waitFor(() => expect(document.querySelector(".ap-agent")).toBeTruthy());
        expect(document.querySelector(".ap-speed")).toBeNull();
        receive(sock, {
          type: "agent_updated",
          workspaceId: "w1",
          agent: { ...a1, outputSpeed: DECODE_SPEED },
        });
        expect(document.querySelector(".ap-speed")?.textContent).toBe("43 tok/s");
        receive(sock, {
          type: "agent_updated",
          workspaceId: "w1",
          agent: { ...a1, outputSpeed: MODEL_SPEED },
        });
        expect(document.querySelector(".ap-speed")?.textContent).toBe("8.4 tok/s");
      } finally {
        unmount();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ClientStore output speed stream and clear handling", () => {
  it("applies live output_speed without clearing liveThinking, persists on message_done, and clears on agent_updated", () => {
    const store = new ClientStore({ retainInactive: false, scheduler: MANUAL_SCHEDULER });
    const a1 = agent("a1", { name: "Alpha" });
    store.applyFrame({
      type: "workspace_created",
      workspace: workspace("w1", {
        agents: [a1],
        messages: [
          message("m1", {
            kind: "agent",
            agentId: "a1",
            status: "streaming",
            content: "",
            liveThinking: "thinking...",
            liveThinkingSince: 1000,
          }),
        ],
      }),
    });

    store.applyFrame({
      type: "stream_event",
      workspaceId: "w1",
      messageId: "m1",
      event: { kind: "output_speed", content: "", outputSpeed: MODEL_SPEED },
    });
    store.flushStreamEvents();
    const streamingMsg = store.getState().workspaces[0].messages[0];
    expect(streamingMsg.outputSpeed).toEqual(MODEL_SPEED);
    expect(streamingMsg.liveThinking).toBe("thinking...");
    expect(streamingMsg.events ?? []).toHaveLength(0);

    store.applyFrame({
      type: "agent_updated",
      workspaceId: "w1",
      agent: { ...a1, outputSpeed: DECODE_SPEED },
    });
    expect(store.getState().workspaces[0].agents[0].outputSpeed).toEqual(DECODE_SPEED);

    store.applyFrame({
      type: "message_done",
      workspaceId: "w1",
      messageId: "m1",
      status: "done",
      content: "Done",
      outputSpeed: DECODE_SPEED,
    });
    expect(store.getState().workspaces[0].messages[0].outputSpeed).toEqual(DECODE_SPEED);

    // /clear sends agent_updated without outputSpeed.
    store.applyFrame({
      type: "agent_updated",
      workspaceId: "w1",
      agent: a1,
    });
    expect(store.getState().workspaces[0].agents[0].outputSpeed).toBeUndefined();
    store.dispose();
  });
});
